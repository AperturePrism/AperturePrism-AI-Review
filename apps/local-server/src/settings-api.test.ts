import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as sources from "../../../packages/github-adapter/src/rule-source.js";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import { ensureRepository } from "./local-store.js";
import { loadLocalReviewRules } from "./review-rules.js";
import { DEFAULT_ISSUE_RESULT_SECTIONS_VALUE } from "../../../packages/issue-analysis/src/prompt.js";

const TOKEN = "settings-token";
const ANALYSIS_KEYS = [
  "spam_handling",
  "issue_auto_assign",
  "issue_assignee",
  "issue_rewrite_title",
  "issue_deep_analysis",
  "issue_use_unified_sections",
  "issue_vision_enabled",
  "issue_reanalyze_min_change",
  "issue_prompt_version",
  "issue_prompt_mode",
  "issue_result_sections",
  "issue_result_sections_bug",
  "issue_result_sections_feature",
  "pr_check_run",
  "pr_auto_review",
  "pr_auto_merge_enabled",
  "pr_auto_merge_method",
  "pr_auto_merge_required_checks",
] as const;

type SettingItem = {
  key: string;
  kind: string;
  source: string;
  value: string;
  defaultValue: string;
  hasValue: boolean;
};

interface Harness {
  base: string;
  runtime: LocalRuntime;
  server: LocalServer;
  dir: string;
}

const harnesses: Harness[] = [];

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-settings-"));
  const runtime = createLocalRuntime({ dataDir: dir, env: {} });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness = {
    base: `http://127.0.0.1:${port}`,
    runtime,
    server,
    dir,
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (!harness) continue;
    await harness.server.close();
    await harness.runtime.close();
    rmSync(harness.dir, { recursive: true, force: true });
  }
});

const headers = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

async function getItems(base: string): Promise<SettingItem[]> {
  const response = await fetch(`${base}/settings`, { headers });
  expect(response.status).toBe(200);
  return ((await response.json()) as { items: SettingItem[] }).items;
}

async function put(base: string, body: unknown) {
  return fetch(`${base}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });
}

describe("local settings API", () => {
  it("keeps global rules private, versioned and within the active size limit", async () => {
    const { base, runtime, dir } = await start();
    const url = base + "/repo-rules/global";
    const read = async () => (await fetch(url, { headers })).json() as Promise<{
      content: string; contentHash: string; maxChars: number;
    }>;
    const initial = await read();
    expect(initial).toMatchObject({ content: "", maxChars: 16000, canManage: true });
    const save = (content: string, expectedContentHash = initial.contentHash) =>
      fetch(url, { headers, method: "PUT", body: JSON.stringify({ content, expectedContentHash }) });
    expect((await put(base, { key: "review_rules_global", value: "bypass" })).status).toBe(400);
    expect((await save("bad\0text")).status).toBe(400);
    expect((await save("x".repeat(16001))).status).toBe(413);
    expect((await put(base, { key: "review_rules_global_tier", value: "large" })).status).toBe(200);
    const content = "审".repeat(64000);
    expect((await save(content)).status).toBe(200);
    expect((await save("stale")).status).toBe(409);
    expect((await read()).content).toBe(content);
    expect((await getItems(base)).some((item) => item.key === "review_rules_global")).toBe(false);
    const preview = await fetch(url + "/from-url", {
      method: "POST", headers, body: JSON.stringify({ url: "http://127.0.0.1/rules" }),
    });
    expect(preview.status).toBe(400);
    const reopened = createLocalRuntime({ dataDir: dir, env: {} });
    try {
      expect(await loadLocalReviewRules(reopened.database().db, "octo/other")).toContain(content);
    } finally {
      await reopened.close();
    }
    expect((await save("", (await read()).contentHash)).status).toBe(200);
    expect(await loadLocalReviewRules(runtime.database().db, "octo/other")).toBe("");
  });

  it("previews URL text without saving it and imports into the selected repository", async () => {
    const { base, runtime } = await start();
    const { db } = runtime.database();
    const repo = await ensureRepository(db, "octo/demo");
    const url = "https://example.org/rules.md";
    const source = vi.spyOn(sources, "fetchPublicRuleSourceText").mockResolvedValue({
      content: "imported-policy", sourceUrl: url, truncated: false,
    });
    try {
      const preview = await fetch(base + "/repo-rules/global/from-url", {
        method: "POST", headers, body: JSON.stringify({ url }),
      });
      expect(await preview.json()).toMatchObject({ content: "imported-policy" });
      expect(await loadLocalReviewRules(db, "octo/demo")).toBe("");
      const imported = await fetch(base + "/repo-rules/" + repo!.id + "/from-url", {
        method: "POST", headers, body: JSON.stringify({ url, path: "imported.md" }),
      });
      expect(imported.status).toBe(200);
      expect(await loadLocalReviewRules(db, "octo/demo")).toContain("imported-policy");
      expect(source).toHaveBeenCalledTimes(2);
    } finally {
      source.mockRestore();
    }
  });

  it("explains URL import failures instead of one generic message", async () => {
    const { base } = await start();
    const preview = () => fetch(base + "/repo-rules/global/from-url", {
      method: "POST", headers,
      body: JSON.stringify({ url: "https://example.org/rules.md" }),
    });
    const source = vi.spyOn(sources, "fetchPublicRuleSourceText")
      .mockRejectedValueOnce(
        new sources.RuleSourceError("http_error", "external repo rules returned HTTP 404", 404),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("connect ETIMEDOUT"), { code: "ETIMEDOUT" }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }),
      );
    try {
      const notFound = await preview();
      expect(notFound.status).toBe(400);
      expect(await notFound.json()).toMatchObject({
        reason: "http_error",
        detail: "链接返回 HTTP 404，请确认链接公开可访问、不指向需要登录的页面",
      });
      const timeout = await preview();
      expect(timeout.status).toBe(504);
      expect(await timeout.json()).toMatchObject({ reason: "import_timeout" });
      const unreachable = await preview();
      expect(unreachable.status).toBe(502);
      expect(await unreachable.json()).toMatchObject({ reason: "import_failed" });
    } finally {
      source.mockRestore();
    }
  });

  it("isolates local files and supports repository overrides and reset", async () => {
    const { base, runtime } = await start();
    const { db } = runtime.database();
    const repo = await ensureRepository(db, "octo/demo");
    await ensureRepository(db, "octo/other");
    const url = base + "/repo-rules/" + repo!.id;
    const write = (path: string, content: string) => fetch(url + "/file", {
      headers, method: "PUT", body: JSON.stringify({ path, content }),
    });
    expect((await write("../oops.md", "outside")).status).toBe(400);
    expect((await write("demo.md", "x".repeat(8001))).status).toBe(413);
    expect((await write("demo.md", "first")).status).toBe(200);
    expect((await write("demo.md", "second")).status).toBe(200);
    expect(await (await fetch(url, { headers })).json()).toMatchObject({
      enabled: true, files: [{ path: "demo.md" }],
    });
    const file = url + "/file?path=demo.md";
    expect(await (await fetch(file, { headers })).json()).toMatchObject({ content: "second" });
    expect(await loadLocalReviewRules(db, "octo/demo")).toContain("second");
    expect(await loadLocalReviewRules(db, "octo/other")).toBe("");
    const key = "repo_rules_enabled";
    await put(base, { key, value: "false" });
    expect(await loadLocalReviewRules(db, "octo/demo")).toBe("");
    const override = (value: string | null) => fetch(base + "/repositories/" + repo!.id + "/settings", {
      headers, method: "PUT", body: JSON.stringify({ key, value }),
    });
    expect((await override("true")).status).toBe(200);
    expect(await loadLocalReviewRules(db, "octo/demo")).toContain("second");
    expect((await override(null)).status).toBe(200);
    expect(await loadLocalReviewRules(db, "octo/demo")).toBe("");
    expect((await fetch(file, { headers, method: "DELETE" })).status).toBe(200);
    expect((await fetch(file, { headers })).status).toBe(404);
  });

  it("lists every analysis setting with registry defaults", async () => {
    const { base } = await start();
    const items = await getItems(base);
    const byKey = new Map(items.map((item) => [item.key, item]));

    for (const key of ANALYSIS_KEYS) {
      expect(byKey.has(key), `missing setting ${key}`).toBe(true);
    }
    const autoMerge = byKey.get("pr_auto_merge_enabled")!;
    expect(autoMerge).toMatchObject({
      kind: "boolean",
      source: "default",
      value: "false",
      defaultValue: "false",
      hasValue: false,
    });
    expect(byKey.get("pr_auto_merge_method")).toMatchObject({
      kind: "enum",
      value: "squash",
    });
    expect(byKey.get("issue_result_sections")).toMatchObject({
      kind: "multicheck",
      value: DEFAULT_ISSUE_RESULT_SECTIONS_VALUE,
    });
  });

  it("saves overrides and reads them back, then clears to default", async () => {
    const { base } = await start();

    const saved = await put(base, { key: "pr_auto_merge_enabled", value: "true" });
    expect(saved.status).toBe(200);
    const method = await put(base, { key: "pr_auto_merge_method", value: "rebase" });
    expect(method.status).toBe(200);
    const checks = await put(base, {
      key: "pr_auto_merge_required_checks",
      value: "ci\nlint",
    });
    expect(checks.status).toBe(200);

    const byKey = new Map((await getItems(base)).map((item) => [item.key, item]));
    expect(byKey.get("pr_auto_merge_enabled")).toMatchObject({
      source: "database",
      value: "true",
      hasValue: true,
    });
    expect(byKey.get("pr_auto_merge_method")?.value).toBe("rebase");
    expect(byKey.get("pr_auto_merge_required_checks")?.value).toBe("ci\nlint");

    const cleared = await put(base, { key: "pr_auto_merge_enabled", value: null });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      status: "ok",
      key: "pr_auto_merge_enabled",
      cleared: true,
    });
    const afterClear = new Map(
      (await getItems(base)).map((item) => [item.key, item]),
    );
    expect(afterClear.get("pr_auto_merge_enabled")).toMatchObject({
      source: "default",
      value: "false",
      hasValue: false,
    });
  });

  it("rejects invalid values and unknown keys with 400", async () => {
    const { base } = await start();

    const invalid = await put(base, {
      key: "pr_auto_merge_enabled",
      value: "yes",
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({
      status: "error",
      reason: "invalid_setting_value",
    });

    const invalidMethod = await put(base, {
      key: "pr_auto_merge_method",
      value: "fast-forward",
    });
    expect(invalidMethod.status).toBe(400);

    const unknown = await put(base, { key: "not_a_setting", value: "true" });
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toEqual({
      status: "error",
      reason: "unsupported_setting_key",
    });
  });
});
