/**
 * 传输层故障诊断：把 fetch 抛出的错误链整理成一句人读原因。
 *
 * Node 的 fetch（undici）只把最外层写成 `fetch failed`，真正的 errno
 * （ENOTFOUND / ECONNREFUSED / CERT_HAS_EXPIRED / UND_ERR_CONNECT_TIMEOUT）
 * 藏在 `error.cause` 里。此前适配器只取 `error.message`，于是任务详情里
 * 只剩「连接模型服务失败」，用户无法判断是 DNS、TLS、代理还是超时。
 *
 * @example
 * describeTransportError(new TypeError("fetch failed", { cause: errnoError }));
 * // "fetch failed / getaddrinfo ENOTFOUND api.example / ENOTFOUND"
 */
import type { ModelErrorCategory } from "../../../packages/domain/src/index.js";
import { redactDiagnosticText } from "../../observability/src/redaction.js";

/** cause 链通常只有两层；留一点余量覆盖 AggregateError 包装。 */
const MAX_CAUSE_DEPTH = 4;

/** 这些错误码代表「等太久」，与「地址/证书不通」需要不同的提示与重试策略。 */
const TIMEOUT_CODES = new Set([
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
]);

/** 单次重试有可能自愈的瞬时故障；DNS/证书类错误重试也不会变好。 */
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "EAI_AGAIN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPROTO",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
]);

type ErrorLike = {
  message?: unknown;
  code?: unknown;
  cause?: unknown;
  errors?: unknown;
};

function asErrorLike(value: unknown): ErrorLike | null {
  return value !== null && typeof value === "object"
    ? (value as ErrorLike)
    : null;
}

/**
 * 沿 cause 链（含 AggregateError 的 errors）取第一个可用的错误码。
 * undici 的 connect 失败在双栈地址上会包成 AggregateError，错误码在子项里。
 */
export function transportErrorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    const record = asErrorLike(current);
    if (record === null) return undefined;
    if (typeof record.code === "string" && record.code.length > 0)
      return record.code;
    if (Array.isArray(record.errors) && record.errors.length > 0) {
      for (const nested of record.errors) {
        const code = transportErrorCode(nested);
        if (code !== undefined) return code;
      }
    }
    current = record.cause;
  }
  return undefined;
}

/**
 * 拼出「最外层 message / 内层 message / 错误码」的诊断串，并做保守脱敏。
 * 只读取 Error 的 message/code，绝不回显请求头或响应正文。
 */
export function describeTransportError(
  error: unknown,
  maxLength = 200,
): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    const record = asErrorLike(current);
    if (record === null || seen.has(current)) break;
    seen.add(current);
    if (typeof record.message === "string") {
      const message = record.message.trim();
      if (message.length > 0 && !parts.includes(message)) parts.push(message);
    }
    if (typeof record.code === "string" && !parts.includes(record.code))
      parts.push(record.code);
    const nested =
      Array.isArray(record.errors) && record.errors.length > 0
        ? record.errors[0]
        : record.cause;
    current = nested;
  }
  return redactDiagnosticText(
    parts.length > 0 ? parts.join(" / ") : "transport failure",
    maxLength,
  );
}

/**
 * 超时和断连都会被打包成同一个 TypeError；按错误码分开后，上层才能把
 * 「网关太慢」与「地址/证书不通」分别提示，而不是一律「连接失败」。
 */
export function transportErrorCategory(error: unknown): ModelErrorCategory {
  const code = transportErrorCode(error);
  if (code !== undefined && TIMEOUT_CODES.has(code)) return "timeout";
  if (error instanceof Error && error.name === "TimeoutError")
    return "timeout";
  return "connection_failed";
}

/** 只有可能自愈的瞬时故障才值得立刻重试一次；DNS/证书错误重试没有意义。 */
export function isRetryableTransportError(error: unknown): boolean {
  const code = transportErrorCode(error);
  return code === undefined || RETRYABLE_CODES.has(code);
}
