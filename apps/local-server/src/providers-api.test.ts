/**
 * 模型列表探活（`POST /setup/models`）走真实 HTTP 上游，但不调用付费模型：
 * 覆盖 Base URL 归一化、已保存密钥只在本地解密、上游错误原因映射。
 */
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { createCredentialCipher } from "../../../packages/config/src/credentials.js";
import { probeProviderModels } from "./providers-api.js";

const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>,
): Promise<string> {
  const server = createServer((req, res) => {
    void Promise.resolve(handler(req, res)).catch(() => res.destroy());
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** 只按顺序返回预置行的最小 select 链，够 `probeProviderModels` 读账号与设置。 */
function fakeDb(rows: unknown[][]): SqliteDatabase {
  const queue = [...rows];
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => queue.shift() ?? [],
  };
  return { select: () => chain } as unknown as SqliteDatabase;
}

describe("probeProviderModels", () => {
  it("归一化 Base URL 并去重排序模型列表", async () => {
    const captures: {
      url: string | undefined;
      authorization: string | undefined;
    }[] = [];
    const upstream = await serve((req, res) => {
      captures.push({ url: req.url, authorization: req.headers.authorization });
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({ data: [{ id: "b" }, { id: "a" }, { id: "a" }] }),
      );
    });

    const result = await probeProviderModels(
      fakeDb([]),
      {},
      { baseUrl: `${upstream}/v1/`, apiKey: "sk-new" },
    );

    expect(result).toEqual({ status: "ok", models: ["a", "b"] });
    expect(captures[0]?.url).toBe("/v1/models");
    expect(captures[0]?.authorization).toBe("Bearer sk-new");
  });

  it("沿用已保存的密钥，只在本地解密后发给已保存的 Base URL", async () => {
    const masterKey = Buffer.alloc(32, 7).toString("base64");
    const sealed = createCredentialCipher(masterKey).seal("sk-saved");
    const captures: (string | undefined)[] = [];
    const upstream = await serve((req, res) => {
      captures.push(req.headers.authorization);
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "saved-model" }] }));
    });
    const db = fakeDb([
      [{ credential: sealed }],
      [{ value: `${upstream}/v1` }],
    ]);

    const result = await probeProviderModels(
      db,
      { CREDENTIAL_MASTER_KEY: masterKey },
      { provider: "p", accountName: "main", baseUrl: `${upstream}/v1` },
    );

    expect(result.models).toEqual(["saved-model"]);
    expect(captures[0]).toBe("Bearer sk-saved");
  });

  it("已保存账号不存在时返回 404，而不是笼统的 not_found", async () => {
    await expect(
      probeProviderModels(
        fakeDb([[]]),
        {},
        { provider: "p", accountName: "missing" },
      ),
    ).rejects.toMatchObject({
      status: 404,
      reason: "provider_account_not_found",
    });
  });

  it("上游拒绝时回传可读原因与上游状态", async () => {
    const upstream = await serve((_req, res) => {
      res.statusCode = 404;
      res.end("not found");
    });

    await expect(
      probeProviderModels(
        fakeDb([]),
        {},
        { baseUrl: `${upstream}/v1`, apiKey: "sk" },
      ),
    ).rejects.toMatchObject({
      status: 502,
      reason: "models_request_failed",
      detail: expect.stringContaining("404") as unknown as string,
    });
  });

  it("连接失败时带上底层 errno，便于区分 DNS、TLS 与代理问题", async () => {
    // 先拿一个确定无人监听的端口，再发请求，制造真实的 ECONNREFUSED。
    const server = createServer(() => undefined);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as AddressInfo).port;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));

    await expect(
      probeProviderModels(
        fakeDb([]),
        {},
        { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "sk" },
      ),
    ).rejects.toMatchObject({
      status: 502,
      reason: "models_fetch_failed",
      detail: expect.stringContaining("ECONNREFUSED") as unknown as string,
    });
  });

  it("缺少 Base URL 与密钥时提示必填", async () => {
    await expect(probeProviderModels(fakeDb([]), {}, {})).rejects.toMatchObject(
      {
        status: 400,
        reason: "base_url_and_api_key_required",
      },
    );
  });
});
