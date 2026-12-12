/**
 * 本地 SARIF 导出：结构合法性、级别映射、定位/指纹、过滤与响应头。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { subjectResults } from "@apertureprism/database/sqlite/schema";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import { LOCAL_SERVER_VERSION } from "./version.js";

const TOKEN = "sarif-token";
const PAT = "ghp_sarifPATvalue0123456789";

type SarifLog = {
  $schema: string;
  version: string;
  runs: {
    tool: {
      driver: {
        name: string;
        version?: string;
        rules: {
          id: string;
          defaultConfiguration: { level: string };
        }[];
      };
    };
    results: {
      ruleId: string;
      ruleIndex: number;
      level: string;
      message: { text: string };
      locations: {
        physicalLocation: {
          artifactLocation: { uri: string };
          region?: { startLine: number };
        };
      }[];
      partialFingerprints?: Record<string, string>;
    }[];
    properties?: Record<string, unknown>;
  }[];
};

interface Harness {
  base: string;
  runtime: LocalRuntime;
  server: LocalServer;
  dir: string;
}

const harnesses: Harness[] = [];

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-sarif-"));
  const runtime = createLocalRuntime({ dataDir: dir, env: {} });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness = { base: `http://127.0.0.1:${port}`, runtime, server, dir };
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

const headers = { authorization: `Bearer ${TOKEN}` };

async function seedResult(
  runtime: LocalRuntime,
  input: {
    id: string;
    subjectNumber: number;
    repositoryFullName: string;
    createdAt: string;
    findings: unknown[];
  },
): Promise<void> {
  const at = new Date(input.createdAt);
  await runtime.database().db.insert(subjectResults).values({
    id: input.id,
    subjectType: "pr",
    subjectNumber: input.subjectNumber,
    repositoryFullName: input.repositoryFullName,
    revision: `rev-${input.id}`,
    result: { summary: "review", findings: input.findings },
    published: true,
    createdAt: at,
    updatedAt: at,
  });
}

async function fetchSarif(
  base: string,
  query = "?type=pr&format=sarif",
): Promise<{ response: Response; log: SarifLog }> {
  const response = await fetch(`${base}/exports/results${query}`, { headers });
  expect(response.status).toBe(200);
  return { response, log: (await response.json()) as SarifLog };
}

describe("local SARIF export", () => {
  it("maps persisted PR findings to a valid SARIF 2.1.0 log", async () => {
    const { base, runtime } = await start();
    await seedResult(runtime, {
      id: "r1",
      subjectNumber: 12,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-01T00:00:00.000Z",
      findings: [
        {
          rule: "sql-injection",
          severity: "critical",
          file: "src/app.ts",
          message: `unsafe query, token ${PAT}`,
          suggestion: "use parameters",
          afterLine: 12,
        },
        // 缺少文件路径：输出 result 但不输出 locations。
        { rule: "style", severity: "low", message: "long line" },
        { severity: "medium", file: "src/b.ts", message: "weak hash" },
      ],
    });

    const { response, log } = await fetchSarif(base);
    expect(response.headers.get("content-type")).toBe(
      "application/sarif+json; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="aperture-pr-results.sarif"',
    );

    expect(log.version).toBe("2.1.0");
    expect(log.$schema).toContain("sarif-2.1.0");
    const run = log.runs[0]!;
    expect(run.tool.driver.name).toBe("AperturePrism AI Review");
    expect(run.tool.driver.version).toBe(LOCAL_SERVER_VERSION);
    expect(run.results).toHaveLength(3);

    const [withPath, withoutPath, medium] = run.results;
    expect(withPath).toMatchObject({
      ruleId: "sql-injection",
      level: "error",
      ruleIndex: 0,
    });
    expect(withPath?.message.text).toContain("unsafe query");
    expect(withPath?.locations[0]?.physicalLocation.artifactLocation.uri).toBe(
      "src/app.ts",
    );
    expect(withPath?.locations[0]?.physicalLocation.region?.startLine).toBe(12);
    expect(withPath?.partialFingerprints?.["apertureprism/v1"]).toMatch(
      /^[0-9a-f]{32}$/,
    );

    expect(withoutPath?.ruleId).toBe("style");
    expect(withoutPath?.level).toBe("note");
    expect(withoutPath?.locations).toEqual([]);

    // 缺省 rule 时回落到 ai-review；medium → warning。
    expect(medium?.ruleId).toBe("ai-review");
    expect(medium?.level).toBe("warning");

    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      "sql-injection",
      "style",
      "ai-review",
    ]);
    expect(run.tool.driver.rules[0]?.defaultConfiguration.level).toBe("error");

    // PAT 不会被写进 SARIF。
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain(PAT);
    expect(serialized).toContain("[REDACTED TOKEN]");
  });

  it("returns a valid empty log when nothing matches", async () => {
    const { base } = await start();
    const { response, log } = await fetchSarif(base);
    expect(response.headers.get("content-disposition")).toContain(".sarif");
    expect(log.runs).toHaveLength(1);
    expect(log.runs[0]?.results).toEqual([]);
    expect(log.runs[0]?.tool.driver.rules).toEqual([]);
  });

  it("filters by repository, type and since, and validates query params", async () => {
    const { base, runtime } = await start();
    await seedResult(runtime, {
      id: "r1",
      subjectNumber: 12,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-01T00:00:00.000Z",
      findings: [{ rule: "a", severity: "high", file: "a.ts", message: "x" }],
    });
    await seedResult(runtime, {
      id: "r2",
      subjectNumber: 13,
      repositoryFullName: "other/repo",
      createdAt: "2026-12-05T00:00:00.000Z",
      findings: [{ rule: "b", severity: "low", file: "b.ts", message: "y" }],
    });

    const scoped = await fetchSarif(
      base,
      "?type=pr&format=sarif&repository=octo%2Fdemo",
    );
    expect(scoped.log.runs[0]?.results).toHaveLength(1);
    expect(scoped.log.runs[0]?.results[0]?.ruleId).toBe("a");
    expect(scoped.response.headers.get("content-disposition")).toBe(
      'attachment; filename="octo-demo.sarif"',
    );

    const since = await fetchSarif(
      base,
      "?type=pr&format=sarif&since=2026-12-03T00:00:00.000Z",
    );
    expect(since.log.runs[0]?.results.map((item) => item.ruleId)).toEqual(["b"]);

    const limited = await fetchSarif(base, "?type=pr&format=sarif&limit=1");
    expect(limited.log.runs[0]?.results).toHaveLength(1);
    expect(limited.log.runs[0]?.results[0]?.ruleId).toBe("b");

    const issues = await fetchSarif(base, "?type=issue&format=sarif");
    expect(issues.log.runs[0]?.results).toEqual([]);

    for (const query of [
      "?type=pr&format=csv",
      "?type=pr&format=sarif&limit=0",
      "?type=pr&format=sarif&limit=5001",
      "?type=pr&format=sarif&repository=not-a-repo",
      "?type=pr&format=sarif&since=not-a-date",
      "?type=unknown&format=sarif",
    ]) {
      const response = await fetch(`${base}/exports/results${query}`, {
        headers,
      });
      expect(response.status, query).toBe(400);
    }
  });
});

type SubjectSarifLog = SarifLog & {
  runs: (SarifLog["runs"][number] & {
    invocations: { executionSuccessful: boolean; endTime: string }[];
    results: {
      ruleId: string;
      level: string;
      message: { text: string };
      locations: {
        physicalLocation: {
          artifactLocation: { uri: string };
          region?: { startLine: number; endLine?: number };
        };
      }[];
      partialFingerprints?: Record<string, string>;
    }[];
  })[];
};

async function fetchSubjectSarif(
  base: string,
  path: string,
): Promise<{ response: Response; log: SubjectSarifLog }> {
  const response = await fetch(`${base}${path}`, { headers });
  expect(response.status).toBe(200);
  return { response, log: (await response.json()) as SubjectSarifLog };
}

describe("local SARIF export per subject", () => {
  it("exports one PR result with locations, levels and invocations", async () => {
    const { base, runtime } = await start();
    await seedResult(runtime, {
      id: "s1",
      subjectNumber: 12,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-02T03:04:05.000Z",
      findings: [
        {
          rule: "sql-injection",
          severity: "high",
          file: "src/app.ts",
          message: "unsafe query",
          afterLine: 12,
          endLine: 18,
        },
        { rule: "style", severity: "low", file: "src/b.ts", message: "long line", afterLine: 3 },
      ],
    });

    const { response, log } = await fetchSubjectSarif(base, "/results/pr/12/sarif");
    expect(response.headers.get("content-type")).toBe(
      "application/sarif+json; charset=utf-8",
    );
    expect(response.headers.get("content-disposition")).toBe(
      'attachment; filename="octo-demo-pr-12.sarif.json"',
    );
    expect(response.headers.get("x-findings")).toBe("2");

    expect(log.version).toBe("2.1.0");
    expect(log.$schema).toContain("sarif-2.1.0");
    const run = log.runs[0]!;
    expect(run.tool.driver.name).toBe("AperturePrism AI Review");
    expect(run.tool.driver.version).toBe(LOCAL_SERVER_VERSION);
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      "sql-injection",
      "style",
    ]);
    expect(run.invocations).toEqual([
      { executionSuccessful: true, endTime: "2026-12-02T03:04:05.000Z" },
    ]);

    const [first, second] = run.results;
    expect(first).toMatchObject({ ruleId: "sql-injection", level: "error" });
    expect(first?.locations[0]?.physicalLocation).toEqual({
      artifactLocation: { uri: "src/app.ts", uriBaseId: "%SRCROOT%" },
      region: { startLine: 12, startColumn: 1, endLine: 18 },
    });
    // 只有 afterLine 时 endLine 与 startLine 相同。
    expect(second?.level).toBe("note");
    expect(second?.locations[0]?.physicalLocation.region).toEqual({
      startLine: 3,
      startColumn: 1,
      endLine: 3,
    });

    // 指纹在同一结果上稳定，便于跨次去重。
    const again = await fetchSubjectSarif(base, "/results/pr/12/sarif");
    expect(again.log.runs[0]?.results[0]?.partialFingerprints).toEqual(
      first?.partialFingerprints,
    );
    expect(first?.partialFingerprints?.["apertureprism/v1"]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("scopes the export to one repository and revision", async () => {
    const { base, runtime } = await start();
    const finding = (rule: string) => ({
      rule,
      severity: "high",
      file: "src/a.ts",
      message: rule,
      afterLine: 1,
    });
    await seedResult(runtime, {
      id: "old",
      subjectNumber: 12,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-01T00:00:00.000Z",
      findings: [finding("demo-old")],
    });
    await seedResult(runtime, {
      id: "new",
      subjectNumber: 12,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-02T00:00:00.000Z",
      findings: [finding("demo-new")],
    });
    await seedResult(runtime, {
      id: "other",
      subjectNumber: 12,
      repositoryFullName: "acme/other",
      createdAt: "2026-12-03T00:00:00.000Z",
      findings: [finding("other-repo")],
    });
    const rules = async (query: string) => {
      const response = await fetch(`${base}/results/pr/12/sarif${query}`, { headers });
      expect(response.status).toBe(200);
      const log = (await response.json()) as SarifLog;
      return (log.runs[0]?.results ?? []).map((r) => r.ruleId);
    };

    // 同号 PR 不会混入其他仓库，也只取该仓库最新 revision。
    expect(await rules("?repository=octo/demo")).toEqual(["demo-new"]);
    expect(await rules("?repository=octo/demo&revision=rev-old")).toEqual(["demo-old"]);
    expect(await rules("?repository=acme/other")).toEqual(["other-repo"]);
    // 不带参数时只导出最新一条所属的仓库与版本，而不是三者合并。
    expect(await rules("")).toEqual(["other-repo"]);
  });

  it("returns an empty results array when the stored result has no findings", async () => {
    const { base, runtime } = await start();
    await runtime.database().db.insert(subjectResults).values({
      id: "s2",
      subjectType: "pr",
      subjectNumber: 13,
      repositoryFullName: "octo/demo",
      revision: "rev",
      result: { summary: "nothing to report" },
      published: true,
      createdAt: new Date("2026-12-03T00:00:00.000Z"),
      updatedAt: new Date("2026-12-03T00:00:00.000Z"),
    });

    const { log } = await fetchSubjectSarif(base, "/results/pr/13/sarif");
    expect(log.runs[0]?.results).toEqual([]);
    expect(log.runs[0]?.tool.driver.rules).toEqual([]);
  });

  it("rejects issues, invalid paths and unknown subjects", async () => {
    const { base, runtime } = await start();
    await seedResult(runtime, {
      id: "s3",
      subjectNumber: 7,
      repositoryFullName: "octo/demo",
      createdAt: "2026-12-01T00:00:00.000Z",
      findings: [{ rule: "a", severity: "medium", file: "a.ts", message: "x" }],
    });

    const issue = await fetch(`${base}/results/issue/7/sarif`, { headers });
    expect(issue.status).toBe(400);
    expect(await issue.json()).toMatchObject({ reason: "sarif_pr_only" });

    for (const path of [
      "/results/foo/7/sarif",
      "/results/pr/abc/sarif",
      "/results/pr/0/sarif",
      "/results/pr/sarif",
    ]) {
      const response = await fetch(`${base}${path}`, { headers });
      expect(response.status, path).toBe(400);
    }

    const missing = await fetch(`${base}/results/pr/999/sarif`, { headers });
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ reason: "result_not_found" });
  });
});
