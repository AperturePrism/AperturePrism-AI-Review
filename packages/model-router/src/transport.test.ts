/** 模型传输层：IPv4 优先的地址遍历、单地址连接超时与重定向跟随。 */
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
  createModelFetch,
  DEFAULT_MODEL_CONNECT_TIMEOUT_MS,
  MAX_MODEL_CONNECT_TIMEOUT_MS,
  readModelConnectTimeoutMs,
  resolveModelAddresses,
} from "./transport.js";

const servers = new Set<Server>();

type TestServer = { url: string; hits: () => number };

async function startServer(
  handler: (url: string, response: ServerResponse) => void,
): Promise<TestServer> {
  let hits = 0;
  const server = createServer((request, response) => {
    hits += 1;
    handler(request.url ?? "/", response);
  });
  servers.add(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/v1/chat`,
    hits: () => hits,
  };
}

afterEach(async () => {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
  servers.clear();
});

describe("model connect timeout configuration", () => {
  it("defaults to 30s and honors MODEL_CONNECT_TIMEOUT_MS", () => {
    expect(DEFAULT_MODEL_CONNECT_TIMEOUT_MS).toBe(30_000);
    expect(readModelConnectTimeoutMs({})).toBe(DEFAULT_MODEL_CONNECT_TIMEOUT_MS);
    expect(
      readModelConnectTimeoutMs({ MODEL_CONNECT_TIMEOUT_MS: "45000" }),
    ).toBe(45_000);
  });

  it("ignores invalid values instead of disabling the timeout", () => {
    for (const raw of ["", "   ", "0", "-1", "abc"]) {
      expect(readModelConnectTimeoutMs({ MODEL_CONNECT_TIMEOUT_MS: raw })).toBe(
        DEFAULT_MODEL_CONNECT_TIMEOUT_MS,
      );
    }
    expect(
      readModelConnectTimeoutMs({ MODEL_CONNECT_TIMEOUT_MS: "9999999" }),
    ).toBe(MAX_MODEL_CONNECT_TIMEOUT_MS);
  });
});

describe("address ordering", () => {
  it("tries IPv4 first but keeps every address as a fallback", async () => {
    const addresses = await resolveModelAddresses(
      "gateway.example",
      async () => [
        { address: "2001:db8::1", family: 6 },
        { address: "203.0.113.10", family: 4 },
        { address: "203.0.113.11", family: 4 },
      ],
    );
    expect(addresses).toEqual([
      { address: "203.0.113.10", family: 4 },
      { address: "203.0.113.11", family: 4 },
      { address: "2001:db8::1", family: 6 },
    ]);
  });

  it("skips DNS for IP literals such as the local Ollama gateway", async () => {
    let lookups = 0;
    const addresses = await resolveModelAddresses("127.0.0.1", async () => {
      lookups += 1;
      return [];
    });
    expect(addresses).toEqual([{ address: "127.0.0.1", family: 4 }]);
    expect(lookups).toBe(0);
  });
});

describe("createModelFetch", () => {
  it("falls back to the next address when the first one is unreachable", async () => {
    const target = await startServer((_url, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
    const modelFetch = createModelFetch({
      connectTimeoutMs: 500,
      // 双栈域名的典型形态：前一个地址没有出口，后一个才是真实网关。
      resolveAddresses: async () => [
        { address: "127.0.0.2", family: 4 },
        { address: "127.0.0.1", family: 4 },
      ],
    });
    const response = await modelFetch(target.url, {
      method: "POST",
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('{"ok":true}');
    expect(target.hits()).toBe(1);
  });

  it("bounds every address by connectTimeoutMs instead of the OS default", async () => {
    const modelFetch = createModelFetch({
      connectTimeoutMs: 120,
      // TEST-NET-1：没有服务会应答，只能靠连接超时收场。
      resolveAddresses: async () => [{ address: "192.0.2.1", family: 4 }],
    });
    const startedAt = Date.now();
    await expect(modelFetch("http://gateway.example/v1/chat")).rejects.toThrow();
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  it("follows gateway redirects to the final response", async () => {
    const target = await startServer((url, response) => {
      if (url === "/v1/chat") {
        response.writeHead(302, { location: "/v1/chat/final" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
    expect(await (await createModelFetch()(target.url)).text()).toBe(
      '{"ok":true}',
    );
    expect(target.hits()).toBe(2);
  });

  it("keeps caller cancellation distinct from a connect timeout", async () => {
    const controller = new AbortController();
    const modelFetch = createModelFetch({
      connectTimeoutMs: 5_000,
      resolveAddresses: async () => [{ address: "192.0.2.1", family: 4 }],
    });
    const pending = modelFetch("http://gateway.example/v1/chat", {
      signal: controller.signal,
    });
    const assertion = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    controller.abort();
    await assertion;
  });

  it("rejects a non-string body instead of sending a broken request", async () => {
    const modelFetch = createModelFetch();
    await expect(
      modelFetch("http://127.0.0.1:1/v1/chat", {
        method: "POST",
        body: new Uint8Array([1, 2, 3]),
      }),
    ).rejects.toThrow(TypeError);
  });
});
