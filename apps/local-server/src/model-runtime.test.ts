/**
 * 多账号同网关：每个候选账号必须用自己的密钥请求。
 * 回归 issue：所有候选共用第一个账号的密钥，上游回
 * 「Model ... is not supported by any configured account in this group」。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  modelRolePolicies,
  providerAccounts,
} from "@apertureprism/database/sqlite/schema";
import { createCredentialCipher } from "../../../packages/config/src/credentials.js";
import { setSetting } from "./local-store.js";
import { resolveModelRuntime } from "./model-runtime.js";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";

const dirs: string[] = [];
const runtimes: LocalRuntime[] = [];

afterEach(async () => {
  for (const runtime of runtimes.splice(0)) await runtime.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("resolveModelRuntime multi-account", () => {
  it("uses each candidate account's own key for the same provider", async () => {
    const dir = mkdtempSync(join(tmpdir(), "aprism-model-runtime-"));
    dirs.push(dir);
    const masterKey = Buffer.alloc(32, 7).toString("base64");
    const env = { CREDENTIAL_MASTER_KEY: masterKey } as NodeJS.ProcessEnv;
    const runtime = createLocalRuntime({ dataDir: dir, env });
    runtimes.push(runtime);
    const { db } = runtime.database();

    const cipher = createCredentialCipher(masterKey);
    await db.insert(providerAccounts).values([
      {
        id: "acct-a",
        provider: "openai-compatible",
        name: "acct-a",
        encryptedCredential: cipher.seal("key-a"),
      },
      {
        id: "acct-b",
        provider: "openai-compatible",
        name: "acct-b",
        encryptedCredential: cipher.seal("key-b"),
      },
    ]);
    await setSetting(
      db,
      "model_provider_base_url:openai-compatible",
      "https://gateway.example/v1",
    );
    await db.insert(modelRolePolicies).values({
      id: "policy-1",
      role: "issue_analysis",
      version: "1",
      candidates: [
        {
          provider: "openai-compatible",
          model: "deepseek-v4.1-flash",
          accountName: "acct-a",
        },
        {
          provider: "openai-compatible",
          model: "deepseek-v4.1-flash",
          accountName: "acct-b",
        },
      ],
    });

    const authorizations: (string | undefined)[] = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      authorizations.push(
        (init?.headers as Record<string, string> | undefined)?.authorization,
      );
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "{}" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const model = await resolveModelRuntime(
      db,
      "issue_analysis",
      env,
      fetchImpl,
    );
    const adapter = model.adapters.get("openai-compatible");
    expect(adapter).toBeDefined();
    expect(model.candidates).toHaveLength(2);
    for (const candidate of model.candidates) {
      await adapter?.invoke(
        candidate,
        { messages: [{ role: "user", content: "analyze" }] },
        new AbortController().signal,
      );
    }
    expect(authorizations).toEqual(["Bearer key-a", "Bearer key-b"]);
  });
});
