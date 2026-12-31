import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { createSqliteSettingsStore } from "../../../packages/database/src/sqlite/settings-store.js";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { ensureRepository } from "./local-store.js";
import { loadLocalReviewRules } from "./review-rules.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 仓库规则目录里有 a.md 与 demo.md；其余请求返回 404。 */
function githubWithRuleDir(): typeof fetch {
  const files: Record<string, string> = {
    "a.md": "来自仓库的规则 A",
    "demo.md": "仓库里的 demo（应被本机同名文件覆盖）",
  };
  return (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const path = decodeURIComponent(url.pathname);
    if (/^\/repos\/[^/]+\/[^/]+$/.test(path))
      return jsonResponse({ default_branch: "main" });
    if (path.endsWith("/contents/.apertureprism/rules"))
      return jsonResponse(
        Object.keys(files).map((name) => ({
          type: "file",
          name,
          path: `.apertureprism/rules/${name}`,
          sha: name,
        })),
      );
    const file = /\/contents\/\.apertureprism\/rules\/(.+)$/.exec(path)?.[1];
    if (file && files[file])
      return jsonResponse({
        type: "file",
        content: Buffer.from(files[file], "utf8").toString("base64"),
        sha: file,
      });
    return jsonResponse({ message: "Not Found" }, 404);
  }) as typeof fetch;
}

describe("单机模式加载审核规则", () => {
  const runtimes: LocalRuntime[] = [];
  const dirs: string[] = [];

  function makeDb(): SqliteDatabase {
    const dir = mkdtempSync(join(tmpdir(), "aprism-rule-load-"));
    dirs.push(dir);
    const runtime = createLocalRuntime({ dataDir: dir, env: {} });
    runtimes.push(runtime);
    return runtime.database().db;
  }

  afterEach(async () => {
    while (runtimes.length > 0) await runtimes.pop()?.close();
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  async function setup() {
    const db = makeDb();
    const repo = await ensureRepository(db, "Octo/Demo");
    if (!repo) throw new Error("repository setup failed");
    const store = createSqliteSettingsStore(db);
    await store.setRepositorySetting(repo.id, "review_rule_file:demo.md", "本机 demo 规则");
    return { db, repo, store };
  }
  const withPat = { env: { GITHUB_PAT: "ghp_test" } };

  it("仓库名大小写不同也能找到本机保存的规则", async () => {
    const { db } = await setup();
    const text = await loadLocalReviewRules(db, "octo/demo");
    expect(text).toContain("本机 demo 规则");
  });

  it("同时读取仓库规则目录，本机同名文件优先", async () => {
    const { db } = await setup();
    const text = await loadLocalReviewRules(db, "octo/demo", {
      ...withPat,
      fetchImpl: githubWithRuleDir(),
    });
    expect(text).toContain("来自仓库的规则 A");
    expect(text).toContain("本机 demo 规则");
    expect(text).not.toContain("应被本机同名文件覆盖");
  });

  it("没有保存任何本机文件时，仓库规则目录也会注入", async () => {
    const db = makeDb();
    await ensureRepository(db, "octo/demo");
    const text = await loadLocalReviewRules(db, "octo/demo", {
      ...withPat,
      fetchImpl: githubWithRuleDir(),
    });
    expect(text).toContain("来自仓库的规则 A");
  });

  it("关闭开关后不再注入仓库规则，全局规则仍然生效", async () => {
    const { db, repo, store } = await setup();
    await store.setRepositorySetting(repo.id, "repo_rules_enabled", "false");
    const text = await loadLocalReviewRules(db, "octo/demo", {
      ...withPat,
      fetchImpl: githubWithRuleDir(),
    });
    expect(text).toBe("");
  });

  it("读取仓库目录失败时不影响本机规则", async () => {
    const { db } = await setup();
    const failing = (async () =>
      jsonResponse({ message: "Forbidden" }, 403)) as typeof fetch;
    const text = await loadLocalReviewRules(db, "octo/demo", {
      ...withPat,
      fetchImpl: failing,
    });
    expect(text).toContain("本机 demo 规则");
  });
});
