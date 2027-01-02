/**
 * 本地单机网关：用 OpenAI 兼容协议对接 Ollama/LM Studio 等本机模型服务。
 * 复用既有 ModelProviderAdapter 契约与 OpenAI 适配器的请求/响应翻译，
 * 仅补充「无密钥」与可选超时两个 local 场景差异。
 * @example
 * createLocalGatewayAdapter({ baseUrl: "http://127.0.0.1:11434/v1", apiKey: undefined });
 */
import {
  ModelInvocationError,
  type ModelProviderAdapter,
} from "../../../packages/domain/src/index.js";
import { createOpenAICompatibleAdapter } from "./openai-compatible.js";

export type LocalGatewayOptions = {
  /** OpenAI 兼容 base URL，例如 http://127.0.0.1:11434/v1。 */
  baseUrl: string;
  /** 可选 Bearer 密钥；缺省时不发送 Authorization 头。 */
  apiKey?: string | undefined;
  /**
   * 按候选账号解析密钥。同一 provider 下挂多个账号（不同网关分组/令牌）时必须用这个，
   * 否则所有账号都会拿第一个账号的密钥去请求，上游会回
   * 「Model ... is not supported by any configured account in this group」。
   */
  resolveApiKey?: ((accountName: string) => Promise<string>) | undefined;
  /** 默认 "openai-compatible"，需与 local-models 生成的候选 provider 一致。 */
  provider?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** 单次请求的实际耗时上限；超时映射为 ModelInvocationError("timeout")。 */
  timeoutMs?: number | undefined;
  /** 单个地址的连接超时（默认 30s），仅在未注入 fetchImpl 时生效。 */
  connectTimeoutMs?: number | undefined;
  maxResponseBytes?: number | undefined;
};

/**
 * 构造本地网关适配器。请求体、usage 解析与 HTTP 状态映射全部沿用
 * createOpenAICompatibleAdapter，避免本地与服务器版出现两套协议实现。
 */
export function createLocalGatewayAdapter(
  options: LocalGatewayOptions,
): ModelProviderAdapter {
  const provider = options.provider ?? "openai-compatible";
  const apiKey = options.apiKey ?? "";
  const adapter = createOpenAICompatibleAdapter({
    provider,
    baseUrl: options.baseUrl,
    resolveApiKey: options.resolveApiKey ?? (async () => apiKey),
    ...(options.fetchImpl === undefined
      ? {}
      : { fetchImpl: options.fetchImpl }),
    ...(options.connectTimeoutMs === undefined
      ? {}
      : { connectTimeoutMs: options.connectTimeoutMs }),
    ...(options.maxResponseBytes === undefined
      ? {}
      : { maxResponseBytes: options.maxResponseBytes }),
  });

  const timeoutMs = options.timeoutMs;
  if (timeoutMs === undefined) return adapter;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
    throw new RangeError("timeoutMs must be a positive integer");

  return {
    provider,
    invoke: async (candidate, request, signal) => {
      if (signal.aborted)
        throw new ModelInvocationError("canceled", "invocation was canceled");
      const controller = new AbortController();
      let rejectDeadline: (error: ModelInvocationError) => void = () =>
        undefined;
      const ended = new Promise<never>((_resolve, reject) => {
        rejectDeadline = reject;
      });
      const onAbort = () => {
        controller.abort();
        rejectDeadline(
          new ModelInvocationError(
            "canceled",
            "local gateway invocation was canceled",
          ),
        );
      };
      signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        controller.abort();
        rejectDeadline(
          new ModelInvocationError(
            "timeout",
            `local gateway exceeded ${timeoutMs}ms`,
          ),
        );
      }, timeoutMs);
      try {
        return await Promise.race([
          adapter.invoke(candidate, request, controller.signal),
          ended,
        ]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}
