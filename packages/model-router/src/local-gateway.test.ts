import { describe, expect, it } from "vitest";
import {
  type ModelCandidate,
  type ModelInvocationRequest,
} from "../../../packages/domain/src/index.js";
import {
  createLocalGatewayAdapter,
  type LocalGatewayOptions,
} from "./local-gateway.js";

const candidate: ModelCandidate = {
  provider: "openai-compatible",
  model: "qwen2.5-14b-instruct",
  accountName: "local",
};

const request: ModelInvocationRequest = {
  messages: [
    { role: "system", content: "be brief" },
    { role: "user", content: "analyze" },
  ],
};

type FetchCall = { url: string; init: RequestInit };

function gatewayWith(
  responder: (call: FetchCall) => Promise<Response> | Response,
  options: Omit<LocalGatewayOptions, "baseUrl" | "fetchImpl"> = {},
) {
  const calls: FetchCall[] = [];
  const adapter = createLocalGatewayAdapter({
    baseUrl: "http://127.0.0.1:11434/v1/",
    ...options,
    fetchImpl: (async (url, init) => {
      const call = { url: String(url), init: init ?? {} };
      calls.push(call);
      return responder(call);
    }) as typeof fetch,
  });
  return { adapter, calls };
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("local OpenAI-compatible gateway", () => {
  it("posts the model and messages to {baseUrl}/chat/completions", async () => {
    const { adapter, calls } = gatewayWith(
      () =>
        jsonResponse({
          choices: [{ message: { content: "done" } }],
          usage: { prompt_tokens: 21, completion_tokens: 9 },
        }),
      { apiKey: "local-key" },
    );

    const result = await adapter.invoke(
      candidate,
      request,
      new AbortController().signal,
    );

    expect(calls[0]?.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer local-key");
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<
      string,
      unknown
    >;
    expect(body.model).toBe("qwen2.5-14b-instruct");
    expect(body.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "analyze" },
    ]);
    expect(result).toEqual({
      content: "done",
      usage: { inputTokens: 21, outputTokens: 9 },
    });
  });

  it("omits the Authorization header when no key is configured", async () => {
    const { adapter, calls } = gatewayWith(() =>
      jsonResponse({ choices: [{ message: { content: "ok" } }] }),
    );

    await adapter.invoke(candidate, request, new AbortController().signal);

    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers.authorization).toBeUndefined();
    expect(headers["content-type"]).toBe("application/json");
  });

  it("resolves a different key per candidate account", async () => {
    // 同一个网关下挂多个账号（不同分组/令牌）时，每个候选必须用自己的密钥，
    // 否则上游会回「model ... is not supported by any configured account in this group」。
    const { adapter, calls } = gatewayWith(
      () => jsonResponse({ choices: [{ message: { content: "ok" } }] }),
      {
        resolveApiKey: async (accountName) => `key-${accountName}`,
      },
    );

    await adapter.invoke(candidate, request, new AbortController().signal);
    await adapter.invoke(
      { ...candidate, accountName: "second" },
      request,
      new AbortController().signal,
    );

    expect(
      calls.map((call) => (call.init.headers as Record<string, string>).authorization),
    ).toEqual(["Bearer key-local", "Bearer key-second"]);
  });

  it("maps HTTP failures to the shared error category", async () => {
    const { adapter } = gatewayWith(
      () => new Response("gateway exploded", { status: 500 }),
    );

    await expect(
      adapter.invoke(candidate, request, new AbortController().signal),
    ).rejects.toMatchObject({
      name: "ModelInvocationError",
      category: "server_error",
    });
  });

  it("maps an exceeded request budget to timeout", async () => {
    const { adapter } = gatewayWith(
      // 模拟一个不主动结束的本地推理请求，只能由超时中止。
      () => new Promise<Response>(() => undefined),
      { timeoutMs: 5 },
    );

    await expect(
      adapter.invoke(candidate, request, new AbortController().signal),
    ).rejects.toMatchObject({ category: "timeout" });
  });
});
