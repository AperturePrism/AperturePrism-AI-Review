import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { ensureRepository } from "./local-store.js";
import { handleReviewRules } from "./review-rules.js";

type FetchCall = {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
};

type StubFile = { content: string; sha: string };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** 只实现规则同步用到的四个端点，其余请求一律 500，避免静默漏调用。 */
function createGithubStub(
  files: Map<string, StubFile>,
  options: { rejectWrites?: boolean } = {},
) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string"
        ? (JSON.parse(init.body) as Record<string, unknown>)
        : null;
    calls.push({ method, url, body });
    const path = decodeURIComponent(new URL(url).pathname);

    if (method === "GET" && /^\/repos\/[^/]+\/[^/]+$/.test(path)) {
      return jsonResponse({ default_branch: "main" });
    }
    const contents = /^\/repos\/[^/]+\/[^/]+\/contents\/(.+)$/.exec(path);
    if (!contents) return jsonResponse({ message: "unexpected" }, 500);
    const filePath = contents[1] ?? "";
    const existing = files.get(filePath);

    if (method === "GET") {
      if (!existing) return jsonResponse({ message: "Not Found" }, 404);
      return jsonResponse({
        type: "file",
        content: Buffer.from(existing.content, "utf8").toString("base64"),
        sha: existing.sha,
      });
    }
    if (method === "PUT") {
      if (options.rejectWrites)
        return jsonResponse({ message: "protected branch" }, 403);
      const content = Buffer.from(String(body?.content ?? ""), "base64").toString("utf8");
      files.set(filePath, { content, sha: `sha-${files.size + 1}` });
      return jsonResponse({ content: { sha: "new" } }, 201);
    }
    if (method === "DELETE") {
      if (!existing) return jsonResponse({ message: "Not Found" }, 404);
      files.delete(filePath);
      return jsonResponse({ commit: { sha: "deleted" } }, 200);
    }
    return jsonResponse({ message: "unexpected" }, 500);
  }) as typeof fetch;
  return { fetchImpl, calls, files };
}

describe("APP 端规则文件同步到仓库", () => {
  const runtimes: LocalRuntime[] = [];
  const dirs: string[] = [];

  function makeDb(): SqliteDatabase {
    const dir = mkdtempSync(join(tmpdir(), "aprism-rule-sync-"));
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
    const repo = await ensureRepository(db, "octo/demo");
    if (!repo) throw new Error("repository setup failed");
    const files = new Map<string, StubFile>();
    const stub = createGithubStub(files);
    const call = (
      method: string,
      path: string,
      body: Record<string, unknown>,
      fetchImpl: typeof fetch = stub.fetchImpl,
    ) =>
      handleReviewRules(
        db,
        {
          method,
          url: new URL(`http://local/repo-rules/${repo.id}${path}`),
          actor: "tester",
          body,
        },
        { env: { GITHUB_PAT: "ghp_test" }, fetchImpl },
      );
    return { db, repo, files, stub, call };
  }

  it("保存规则文件时创建仓库里的同名文件", async () => {
    const { files, call, stub } = await setup();

    const result = (await call("PUT", "/file", {
      path: "demo.md",
      content: "必须写单测",
    })) as { repoSync?: { status: string; path?: string; action?: string } };

    expect(result.repoSync).toMatchObject({
      status: "synced",
      path: ".apertureprism/rules/demo.md",
      action: "created",
    });
    expect([...files.keys()]).toEqual([".apertureprism/rules/demo.md"]);
    const put = stub.calls.find((item) => item.method === "PUT");
    expect(put?.body).toMatchObject({ branch: "main" });
    expect(put?.body?.sha).toBeUndefined();
    expect(
      Buffer.from(String(put?.body?.content ?? ""), "base64").toString("utf8"),
    ).toBe("必须写单测");
  });

  it("仓库里已有旧内容时带 sha 更新", async () => {
    const { files, call, stub } = await setup();
    files.set(".apertureprism/rules/demo.md", {
      content: "旧规则",
      sha: "sha-old",
    });

    const result = (await call("PUT", "/file", {
      path: "demo.md",
      content: "新规则",
    })) as { repoSync?: { status: string; action?: string } };

    expect(result.repoSync).toMatchObject({ status: "synced", action: "updated" });
    expect(stub.calls.find((item) => item.method === "PUT")?.body?.sha).toBe(
      "sha-old",
    );
    expect(files.get(".apertureprism/rules/demo.md")?.content).toBe("新规则");
  });

  it("内容一致时不产生空提交", async () => {
    const { files, call, stub } = await setup();
    files.set(".apertureprism/rules/demo.md", {
      content: "same",
      sha: "sha-same",
    });

    const result = (await call("PUT", "/file", {
      path: "demo.md",
      content: "same",
    })) as { repoSync?: { status: string; reason?: string } };

    expect(result.repoSync).toMatchObject({
      status: "skipped",
      reason: "unchanged",
    });
    expect(stub.calls.some((item) => item.method === "PUT")).toBe(false);
  });

  it("删除规则文件时一起删除仓库里的文件", async () => {
    const { files, call } = await setup();
    await call("PUT", "/file", { path: "demo.md", content: "old" });
    expect(files.has(".apertureprism/rules/demo.md")).toBe(true);

    const result = (await call("DELETE", "/file?path=demo.md", {})) as {
      repoSync?: { status: string; action?: string };
    };

    expect(result.repoSync).toMatchObject({ status: "synced", action: "deleted" });
    expect(files.has(".apertureprism/rules/demo.md")).toBe(false);
  });

  it("仓库写失败只回报失败原因，本地规则仍然保存", async () => {
    const db = makeDb();
    const repo = await ensureRepository(db, "octo/demo");
    if (!repo) throw new Error("repository setup failed");
    const stub = createGithubStub(new Map(), { rejectWrites: true });

    const result = (await handleReviewRules(
      db,
      {
        method: "PUT",
        url: new URL(`http://local/repo-rules/${repo.id}/file`),
        actor: "tester",
        body: { path: "demo.md", content: "规则" },
      },
      { env: { GITHUB_PAT: "ghp_test" }, fetchImpl: stub.fetchImpl },
    )) as { status: string; repoSync?: { status: string; reason?: string } };

    expect(result.status).toBe("ok");
    expect(result.repoSync).toMatchObject({
      status: "failed",
      reason: "write_failed",
    });
    const read = (await handleReviewRules(
      db,
      {
        method: "GET",
        url: new URL(`http://local/repo-rules/${repo.id}/file?path=demo.md`),
        actor: "tester",
        body: {},
      },
      { env: {} },
    )) as { content: string };
    expect(read.content).toBe("规则");
  });

  it("未配置 PAT 时跳过同步且不发起任何 GitHub 请求", async () => {
    const db = makeDb();
    const repo = await ensureRepository(db, "octo/demo");
    if (!repo) throw new Error("repository setup failed");
    const stub = createGithubStub(new Map());

    const result = (await handleReviewRules(
      db,
      {
        method: "PUT",
        url: new URL(`http://local/repo-rules/${repo.id}/file`),
        actor: "tester",
        body: { path: "demo.md", content: "规则" },
      },
      { env: {}, fetchImpl: stub.fetchImpl },
    )) as { repoSync?: { status: string; reason?: string } };

    expect(result.repoSync).toMatchObject({
      status: "skipped",
      reason: "github_pat_missing",
    });
    expect(stub.calls).toHaveLength(0);
  });
});
