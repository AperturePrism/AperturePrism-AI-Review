import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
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
