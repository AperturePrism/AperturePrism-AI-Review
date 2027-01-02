/**
 * OpenAI 协议：只翻译请求与供应商响应，重试与回退仍由模型路由拥有。
 * @example
 * createOpenAICompatibleAdapter({ provider: "gateway", baseUrl, resolveApiKey, stream: true });
 */
import {
  ModelInvocationError,
  type ModelCandidate,
  type ModelErrorCategory,
  type ModelInvocationRequest,
  type ModelInvocationResponse,
  type ModelMessage,
  type ModelProviderAdapter,
  type ModelToolSpec,
} from "../../../packages/domain/src/index.js";
import { readOpenAIStream, type StreamReadOptions } from "./stream.js";
import { redactDiagnosticText } from "../../observability/src/redaction.js";
import {
  describeTransportError,
  isRetryableTransportError,
  transportErrorCategory,
} from "./transport-error.js";
import { createModelFetch } from "./transport.js";

export type OpenAICompatibleOptions = {
  provider: string;
  baseUrl: string;
  /** Resolves the decrypted API key for an account, kept out of this module. */
  resolveApiKey: (accountName: string) => Promise<string>;
  fetchImpl?: typeof fetch;
  /**
   * 单个地址的连接超时，仅在未注入 fetchImpl 时生效。
   * 默认 30s：比原生 fetch 的 10s 宽裕，IPv6 无出口时来得及切到 IPv4。
   */
  connectTimeoutMs?: number;
  /** 有些网关只可靠支持普通 JSON；流式协议因此显式开启。 */
  stream?: boolean;
  streamOptions?: Omit<StreamReadOptions, "signal">;
  maxResponseBytes?: number;
  /** 仅在受控排障环境使用；默认只保留状态码，避免网关回显提示词。 */
  includeErrorDetail?: boolean;
};

/**
 * 把内部 Message（驼峰 toolCalls/toolCallId）转换成 OpenAI 协议字段
 * （蛇形 tool_calls / tool_call_id）。此前直接透传，导致工具循环的第二轮起
 * （assistant 携带 tool_calls、tool 消息携带 tool_call_id）字段名不被网关识别，
 * 网关返回 5xx → deep 分析（读源码）恒失败（issue #30 的拦路石）。
 */
function toWireContent(message: ModelMessage): unknown {
  // 多模态：有图片块时把纯文本 content 与图片拼成 OpenAI content 数组。
  // 无图片时维持纯字符串，避免改变既有文本请求的报文结构。
  if (message.imageParts && message.imageParts.length > 0) {
    return [
      { type: "text", text: message.content },
      ...message.imageParts.map((part) => ({
        type: "image_url",
        image_url: { url: part.image_url.url },
      })),
    ];
  }
  return message.content;
}

function toWireMessage(message: ModelMessage): Record<string, unknown> {
  const base: Record<string, unknown> = {
    role: message.role,
    content: toWireContent(message),
  };
  if (
    message.role === "assistant" &&
    message.toolCalls &&
    message.toolCalls.length > 0
  ) {
    base.tool_calls = message.toolCalls.map((call) => ({
      id: call.id,
      type: "function",
      function: { name: call.name, arguments: call.arguments },
    }));
  }
  if (message.role === "tool" && message.toolCallId) {
    base.tool_call_id = message.toolCallId;
  }
  return base;
}

/**
 * 序列化工具定义到 OpenAI wire 格式。内部 ModelToolSpec 只含
 * name/description/parameters；网关（MiniMax 等）要求 tools[i].type
 * 必须为 "function"，缺失时返回 invalid tool type 400（issue #71/#73），
 * 因此这里统一补上，同时补 tool_choice 缺省 auto。
 */
function toWireTools(
  tools: readonly ModelToolSpec[],
  toolChoice: ModelInvocationRequest["toolChoice"],
): Record<string, unknown> {
  return {
    tools: tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        ...(tool.parameters === undefined
          ? {}
          : { parameters: tool.parameters }),
      },
    })),
    tool_choice: toolChoice ?? "auto",
  };
}

type ChatCompletionResponse = {
  choices?: {
    message?: {
      content?: unknown;
      /** reasoning 模型（deepseek-v4-pro 等）可能只回 reasoning_content 而 content 为空。 */
      reasoning_content?: unknown;
      tool_calls?: unknown;
    };
  }[];
  usage?: {
    prompt_tokens?: unknown;
    completion_tokens?: unknown;
  };
};

/**
 * Maps transport and protocol failures onto the shared categories. Retry and
 * fallback decisions belong to the router, never to this adapter.
 */
function categorizeStatus(status: number): ModelErrorCategory {
  if (status === 401 || status === 403) return "authentication_failed";
  if (status === 404) return "model_not_found";
  if (status === 408) return "timeout";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server_error";
  return "unknown";
}

function retryAfterMs(headers: Headers): number | undefined {
  const header = headers.get("retry-after");
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
  const date = Date.parse(header);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * 从常见的 OpenAI 兼容错误体里提取「错误码 + 人话」。
 *
 * 只读取 error.message / error.code / error.type 这些标准字段，不回显原始
 * 请求或响应正文，避免把 prompt 内容带进任务错误详情。
 */
function providerErrorSummary(body: string): string | undefined {
  const trimmed = body.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed === null || typeof parsed !== "object") return undefined;
    const root = parsed as Record<string, unknown>;
    const nested =
      root.error !== null && typeof root.error === "object"
        ? (root.error as Record<string, unknown>)
        : root;
    const message =
      typeof nested.message === "string"
        ? nested.message
        : typeof root.error === "string"
          ? root.error
          : undefined;
    const code =
      typeof nested.code === "string"
        ? nested.code
        : typeof nested.type === "string"
          ? nested.type
          : undefined;
    if (!message && !code) return undefined;
    return [code, message].filter(Boolean).join(": ");
  } catch {
    return undefined;
  }
}

/**
 * Context-overflow arrives as a 400 that only the body distinguishes, so the
 * message is inspected without ever echoing prompt content back to callers.
 * 401/403/404 之外的 400 也在这里尽量归类，避免全部落到 unknown 后盲目重试。
 */
function categorizeBadRequest(body: string): ModelErrorCategory {
  const summary = providerErrorSummary(body);
  const normalized = (summary ?? body).toLowerCase();
  if (
    normalized.includes("context length") ||
    normalized.includes("context_length") ||
    normalized.includes("maximum context") ||
    normalized.includes("too many tokens")
  ) {
    return "context_overflow";
  }
  if (
    normalized.includes("invalid_api_key") ||
    normalized.includes("incorrect api key") ||
    normalized.includes("invalid token") ||
    normalized.includes("unauthorized") ||
    normalized.includes("api key")
  ) {
    return "authentication_failed";
  }
  if (
    normalized.includes("model_not_found") ||
    (normalized.includes("model") &&
      (normalized.includes("not found") ||
        normalized.includes("does not exist") ||
        normalized.includes("no such model") ||
        normalized.includes("decommissioned") ||
        normalized.includes("deprecated")))
  ) {
    return "model_not_found";
  }
  if (
    normalized.includes("rate limit") ||
    normalized.includes("too many requests")
  ) {
    return "rate_limited";
  }
  if (
    normalized.includes("invalid_request") ||
    normalized.includes("invalid_parameter") ||
    normalized.includes("unsupported_parameter") ||
    normalized.includes("unsupported parameter") ||
    normalized.includes("invalid value") ||
    normalized.includes("unsupported value") ||
    normalized.includes("not supported")
  ) {
    return "invalid_input";
  }
  return "unknown";
}

type WireCompat = {
  tokenParam: "max_tokens" | "max_completion_tokens" | "none";
  temperature: boolean;
  streamOptions: boolean;
};

const DEFAULT_WIRE_COMPAT: WireCompat = {
  tokenParam: "max_tokens",
  temperature: true,
  streamOptions: true,
};

/** 传输层单次重试前的短暂退避：网关瞬时抖动不该直接判死整个任务。 */
const TRANSPORT_RETRY_DELAY_MS = 300;

/**
 * 部分新模型（o1/o3/gpt-5 等）会以 400 拒绝旧参数：max_tokens 要改成
 * max_completion_tokens，temperature 只接受默认值，stream_options 也可能
 * 不被识别。这里只在错误明确点名某个已发送参数时放宽一次，避免把真正的
 * 配置错误（模型不存在、内容过滤）也当成参数兼容问题。
 */
function relaxBadRequest(
  body: string,
  current: WireCompat,
): WireCompat | undefined {
  const text = (providerErrorSummary(body) ?? body).toLowerCase();
  const mentionsUnsupported = (name: string) => {
    if (!text.includes(name)) return false;
    return (
      text.includes("unsupported") ||
      text.includes("not supported") ||
      text.includes("unknown") ||
      text.includes("unrecognized") ||
      text.includes("invalid") ||
      text.includes("only") ||
      text.includes("default")
    );
  };
  let next = current;
  let changed = false;
  if (
    current.tokenParam === "max_tokens" &&
    mentionsUnsupported("max_tokens")
  ) {
    next = { ...next, tokenParam: "max_completion_tokens" };
    changed = true;
  } else if (
    current.tokenParam === "max_completion_tokens" &&
    mentionsUnsupported("max_completion_tokens")
  ) {
    next = { ...next, tokenParam: "none" };
    changed = true;
  }
  if (current.temperature && mentionsUnsupported("temperature")) {
    next = { ...next, temperature: false };
    changed = true;
  }
  if (current.streamOptions && mentionsUnsupported("stream_options")) {
    next = { ...next, streamOptions: false };
    changed = true;
  }
  return changed ? next : undefined;
}

function integerOrZero(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? Math.trunc(value)
    : 0;
}

/** 普通 JSON 与错误页也限制大小，不能先读进内存再检查。 */
async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const length = Number(response.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) {
    void response.body?.cancel().catch(() => undefined);
    throw new ModelInvocationError(
      "invalid_output",
      "provider response exceeded its byte limit",
    );
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const text: string[] = [];
  let bytes = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    while (true) {
      if (signal.aborted)
        throw new ModelInvocationError(
          "canceled",
          "provider response read was canceled",
        );
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        // 读流失败同样要带底层原因：网关把连接掐断时 errno 才说明是超时还是重置。
        throw new ModelInvocationError(
          transportErrorCategory(error),
          `provider response connection ended unexpectedly: ${describeTransportError(error)}`,
        );
      }
      if (signal.aborted)
        throw new ModelInvocationError(
          "canceled",
          "provider response read was canceled",
        );
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes)
        throw new ModelInvocationError(
          "invalid_output",
          "provider response exceeded its byte limit",
        );
      text.push(decoder.decode(chunk.value, { stream: true }));
    }
    text.push(decoder.decode());
    return text.join("");
  } finally {
    signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export function createOpenAICompatibleAdapter(
  options: OpenAICompatibleOptions,
): ModelProviderAdapter {
  // 默认走自建传输层：原生 fetch 只连 DNS 的第一个地址，双栈网络里 IPv6 没有
  // 出口时会一直挂到连接超时，导致每次重试都死在同一个地址上。
  const fetchImpl =
    options.fetchImpl ??
    createModelFetch(
      options.connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: options.connectTimeoutMs },
    );
  const parsedUrl = new URL(options.baseUrl);
  if (
    !["http:", "https:"].includes(parsedUrl.protocol) ||
    parsedUrl.username ||
    parsedUrl.password ||
    parsedUrl.search ||
    parsedUrl.hash
  )
    throw new RangeError(
      "provider baseUrl must be an HTTP URL without credentials, query, or fragment",
    );
  const maxResponseBytes = options.maxResponseBytes ?? 8_388_608;
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1)
    throw new RangeError("maxResponseBytes must be a positive integer");
  const endpoint = `${options.baseUrl.replace(/\/$/, "")}/chat/completions`;

  return {
    provider: options.provider,
    invoke: async (
      candidate: ModelCandidate,
      request: ModelInvocationRequest,
      signal: AbortSignal,
    ): Promise<ModelInvocationResponse> => {
      if (signal.aborted)
        throw new ModelInvocationError("canceled", "invocation was canceled");
      const apiKey = await options.resolveApiKey(candidate.accountName);
      if (signal.aborted)
        throw new ModelInvocationError(
          "canceled",
          "invocation was canceled while resolving credentials",
        );

      let compat = DEFAULT_WIRE_COMPAT;
      let response: Response | undefined;
      let errorBody = "";
      let transportRetries = 0;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              // 本地网关通常不校验密钥；resolveApiKey 返回空串时不发认证头，
              // 避免发送无意义的 `Authorization: Bearer `。
              ...(apiKey.length > 0
                ? { authorization: `Bearer ${apiKey}` }
                : {}),
            },
            body: JSON.stringify({
              model: candidate.model,
              ...(options.stream
                ? {
                    stream: true,
                    ...(compat.streamOptions
                      ? { stream_options: { include_usage: true } }
                      : {}),
                  }
                : {}),
              messages: request.messages.map(toWireMessage),
              ...(request.tools === undefined || request.tools.length === 0
                ? {}
                : toWireTools(request.tools, request.toolChoice)),
              ...(request.maxOutputTokens === undefined ||
              compat.tokenParam === "none"
                ? {}
                : { [compat.tokenParam]: request.maxOutputTokens }),
              ...(request.temperature === undefined || !compat.temperature
                ? {}
                : { temperature: request.temperature }),
              // response_format is deliberately NOT sent. The newapi gateway
              // times out / 401s / 429s on any request carrying
              // `response_format: json_object` while the same prompt without it
              // returns clean JSON reliably. The prompts already mandate a pure
              // JSON object and the server validates with zod + a bounded
              // repair, so skipping response_format keeps JSON guarantees
              // without tripping the gateway.
            }),
            signal,
          });
        } catch (error) {
          if (signal.aborted)
            throw new ModelInvocationError(
              "canceled",
              "invocation was canceled",
            );
          // 连接重置/连接超时属于瞬时抖动，重试一次通常就能成功；
          // DNS 与证书错误重试也不会变好，直接带原因失败。
          if (transportRetries === 0 && isRetryableTransportError(error)) {
            transportRetries += 1;
            await new Promise((resolve) =>
              setTimeout(resolve, TRANSPORT_RETRY_DELAY_MS),
            );
            if (signal.aborted)
              throw new ModelInvocationError(
                "canceled",
                "invocation was canceled",
              );
            continue;
          }
          throw new ModelInvocationError(
            transportErrorCategory(error),
            `model ${candidate.model}: ${describeTransportError(error)}`,
          );
        }

        if (response.ok) break;
        errorBody = await readBoundedBody(
          response,
          Math.min(maxResponseBytes, 65_536),
          signal,
        ).catch(() => "");
        if (signal.aborted)
          throw new ModelInvocationError(
            "canceled",
            "invocation was canceled while reading provider error",
          );
        // 新模型拒绝旧参数时自动降级一次，避免用户配置正确却一直 400。
        if (response.status === 400 && attempt < 2) {
          const relaxed = relaxBadRequest(errorBody, compat);
          if (relaxed !== undefined) {
            compat = relaxed;
            continue;
          }
        }
        const category =
          response.status === 400
            ? categorizeBadRequest(errorBody)
            : categorizeStatus(response.status);
        const delay = retryAfterMs(response.headers);
        // 网关/供应商的错误正文里通常只有错误码和原因，标准字段默认带出，
        // 否则任务详情只能看到「provider responded with 400」这种无用信息。
        const summary = providerErrorSummary(errorBody);
        const detail =
          summary !== undefined
            ? ` — ${redactDiagnosticText(summary.replace(/\s+/g, " ").trim(), 220)}`
            : options.includeErrorDetail && errorBody.trim().length > 0
              ? ` — ${redactDiagnosticText(errorBody.replace(/\s+/g, " ").trim(), 220)}`
              : "";
        throw new ModelInvocationError(
          category,
          `model ${candidate.model}: provider responded with ${response.status}${detail}`,
          ...(delay === undefined ? [] : [delay]),
        );
      }
      if (response === undefined)
        throw new ModelInvocationError(
          "connection_failed",
          "provider request failed",
        );

      if (
        options.stream ||
        response.headers
          .get("content-type")
          ?.toLowerCase()
          .includes("text/event-stream")
      ) {
        return readOpenAIStream(response, {
          ...options.streamOptions,
          maxBytes: maxResponseBytes,
          signal,
        });
      }

      let parsed: ChatCompletionResponse;
      try {
        parsed = JSON.parse(
          await readBoundedBody(response, maxResponseBytes, signal),
        ) as ChatCompletionResponse;
      } catch (error) {
        if (signal.aborted)
          throw new ModelInvocationError(
            "canceled",
            "invocation was canceled while reading response",
          );
        if (error instanceof ModelInvocationError) throw error;
        throw new ModelInvocationError(
          "invalid_output",
          "provider response was not valid JSON",
        );
      }

      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed)
      )
        throw new ModelInvocationError(
          "invalid_output",
          "provider response was not a completion object",
        );
      if (!Array.isArray(parsed.choices))
        throw new ModelInvocationError(
          "invalid_output",
          "provider response did not contain a choices array",
        );
      const message = parsed.choices[0]?.message;

      const rawCalls = message?.tool_calls;
      if (
        rawCalls !== undefined &&
        rawCalls !== null &&
        !Array.isArray(rawCalls)
      )
        throw new ModelInvocationError(
          "invalid_output",
          "provider tool calls were not an array",
        );
      const toolCalls = Array.isArray(rawCalls)
        ? rawCalls.map((call: unknown) => {
            const invalid = () =>
              new ModelInvocationError(
                "invalid_output",
                "provider returned a malformed tool call",
              );
            if (typeof call !== "object" || call === null) throw invalid();
            const entry = call as { id?: unknown; function?: unknown };
            if (
              typeof entry.id !== "string" ||
              entry.id.trim().length === 0 ||
              typeof entry.function !== "object" ||
              entry.function === null
            )
              throw invalid();
            const fn = entry.function as {
              name?: unknown;
              arguments?: unknown;
            };
            if (
              typeof fn.name !== "string" ||
              fn.name.trim().length === 0 ||
              (fn.arguments !== undefined &&
                fn.arguments !== null &&
                typeof fn.arguments !== "string")
            )
              throw invalid();
            // 无参函数调用允许省略 arguments，按空对象补齐。
            return {
              id: entry.id,
              name: fn.name,
              arguments: typeof fn.arguments === "string" ? fn.arguments : "{}",
            };
          })
        : undefined;

      // content 可能是字符串、null（纯工具调用）或数组（OpenAI 多模态分段）。
      let contentText = "";
      const rawContent = message?.content;
      if (typeof rawContent === "string") contentText = rawContent;
      else if (Array.isArray(rawContent)) {
        contentText = rawContent
          .map((part) =>
            typeof part === "object" &&
            part !== null &&
            typeof (part as { text?: unknown }).text === "string"
              ? ((part as { text: string }).text as string)
              : "",
          )
          .join("");
      }

      const hasToolCalls = toolCalls !== undefined && toolCalls.length > 0;
      // reasoning 模型（deepseek-v4-pro 等）在推理 token 预算内可能把内容都写进
      // reasoning_content，而 content 为空（此前即触 invalid_output 空响应，issue
      // #72 / #226 / #17）。有 tool_calls 时忽略（正文在后续轮次产出）；
      // 否则用 reasoning_content 兜底，避免把模型已产出的判断误判为空响应。
      if (contentText.length === 0 && !hasToolCalls) {
        const reasoning = message?.reasoning_content;
        if (typeof reasoning === "string" && reasoning.trim().length > 0) {
          contentText = reasoning.trim();
        }
      }
      if (contentText.length === 0 && !hasToolCalls)
        throw new ModelInvocationError(
          "invalid_output",
          "provider response did not contain message content",
        );

      return {
        content: contentText,
        usage: {
          inputTokens: integerOrZero(parsed.usage?.prompt_tokens),
          outputTokens: integerOrZero(parsed.usage?.completion_tokens),
        },
        ...(hasToolCalls ? { toolCalls } : {}),
      };
    },
  };
}
