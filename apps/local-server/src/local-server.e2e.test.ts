/**
 * 端到端验收：真实 local-server + local runtime + 临时 SQLite。
 *
 * GitHub PAT 客户端与 OpenAI 兼容网关都通过注入的 fetchImpl 模拟，
 * 测试进程不会访问外网；任何未预期的 URL 都会直接抛错。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalAnalysisHandler } from "./analysis-handler.js";
import { createLocalRuntime, type LocalRuntime } from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";

const TOKEN = "e2e-token";
const MODEL_URL = "https://model.test/v1/chat/completions";

const ISSUE_ANSWER = JSON.stringify({
  contractVersion: "issue-analysis/v1",
  category: "bug",
  summary: "启动崩溃",
  severity: "S2",
  priority: "P2",
  quality: "complete",
  troubleshooting: [],
  proposedChanges: [],
  evidence: [{ kind: "logs", excerpt: "TypeError: x is null" }],
  missingInformation: [],
  suggestedLabels: ["bug"],
  suggestedActions: [],
  confidence: { severity: 0.8, rootCause: 0.6, suggestion: 0.5 },
});

const PR_ANSWER = JSON.stringify({
  contractVersion: "pr-review/v1",
  summary: "小改动，无阻塞问题",
  changedFileCount: 1,
  additions: 2,
  deletions: 1,
  overallTone: "comment",
  findings: [],
});

const PR_DIFF = [
  "diff --git a/src/a.ts b/src/a.ts",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -1 +1,2 @@",
  "-const a = 1;",
  "+const a = 2;",
  "+export { a };",
].join("\n");

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(value: string): Response {
  return new Response(value, {
    status: 200,
    headers: { "content-type": "text/plain" },
  });
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function issuePayload(): Record<string, unknown> {
  return {
    number: 3,
    title: "启动崩溃",
    body: "启动时报 TypeError: x is null",
    state: "open",
    html_url: "https://github.com/octo/demo/issues/3",
    user: { login: "octocat" },
    labels: [{ name: "bug" }],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-02T00:00:00.000Z",
  };
}

function pullRequestPayload(): Record<string, unknown> {
  return {
    number: 7,
    title: "修复启动崩溃",
    body: "补充空值检查",
    state: "open",
    changed_files: 1,
    additions: 2,
    deletions: 1,
    head: { sha: "sha-pr-7", ref: "fix/startup" },
    base: { sha: "sha-base", ref: "main" },
  };
}

function stubFetch(modelRequests: string[]): typeof fetch {
  return async (input, init) => {
    const url = urlOf(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const accept = headers.get("accept") ?? "";
    const body = typeof init?.body === "string" ? init.body : "";

    if (url === MODEL_URL) {
      modelRequests.push(body);
      const content = body.includes("pr-review/v1") ? PR_ANSWER : ISSUE_ANSWER;
      return jsonResponse({
        choices: [{ message: { content } }],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      });
    }

    if (url.endsWith("/repos/octo/demo/issues/3") && method === "GET") {
      return jsonResponse(issuePayload());
    }
    if (url.endsWith("/repos/octo/demo/issues/3/comments") && method === "GET") {
      return jsonResponse([]);
    }
    if (url.endsWith("/repos/octo/demo/issues/3/comments") && method === "POST") {
      return jsonResponse({
        id: 501,
        body: "created",
        html_url: "https://github.com/octo/demo/issues/3#issuecomment-501",
        user: { login: "bot" },
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
    }

    if (url.endsWith("/repos/octo/demo/pulls/7") && method === "GET") {
      return accept.includes("diff")
        ? textResponse(PR_DIFF)
        : jsonResponse(pullRequestPayload());
    }
    if (url.endsWith("/repos/octo/demo/pulls/7/reviews") && method === "POST") {
      return jsonResponse({ id: 901 });
    }

    // 可选的仓库信息与规则文件：仓库里没有时 GitHub 返回 404，不是网络故障。
    if (
      method === "GET" &&
      (url.endsWith("/repos/octo/demo") || url.includes("/contents/"))
    ) {
      return jsonResponse({ message: "Not Found" }, 404);
    }

    throw new Error(`unexpected fetch: ${method} ${url} (accept=${accept})`);
  };
}

interface Harness {
  modelRequests: string[];
  runtime: LocalRuntime;
  server: LocalServer;
  base: string;
  dir: string;
  close(): Promise<void>;
}

const harnesses: Harness[] = [];

async function startHarness(env: NodeJS.ProcessEnv): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-e2e-"));
  const modelRequests: string[] = [];
  const fetchImpl = stubFetch(modelRequests);
  const runtime = createLocalRuntime({
    dataDir: dir,
    env,
    fetchImpl,
    intervals: {
      analysis: 3_600_000,
      scan: 3_600_000,
      index: 3_600_000,
    },
    handlers: ({ db, store }) => ({
      analysis: createLocalAnalysisHandler({ db, store, env, fetchImpl }),
    }),
  });
  runtime.start();
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const harness: Harness = {
    modelRequests,
    runtime,
    server,
    base: `http://127.0.0.1:${port}`,
    dir,
    async close() {
      await server.close();
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  harnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    if (harness) await harness.close();
  }
});

const authHeaders: Record<string, string> = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

async function requestJson(
  base: string,
  path: string,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown; text: string }> {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  return {
    status: response.status,
    body: text ? (JSON.parse(text) as unknown) : null,
    text,
  };
}

function getJson(base: string, path: string) {
  return requestJson(base, path, { headers: authHeaders });
}

function sendJson(
  base: string,
  path: string,
  method: "POST" | "PUT" | "PATCH",
  body: unknown,
) {
  return requestJson(base, path, {
    method,
    headers: authHeaders,
    body: JSON.stringify(body),
  });
}

interface TaskDetail {
  id: string;
  status: string;
  result: unknown;
  publications: { channel: string }[];
}

async function waitForCompleted(
  base: string,
  taskId: string,
): Promise<TaskDetail> {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const { status, body } = await getJson(base, `/tasks/${taskId}`);
    expect(status).toBe(200);
    const detail = body as TaskDetail;
    if (detail.status === "completed") return detail;
    if (detail.status === "failed") {
      throw new Error(`task failed: ${JSON.stringify(detail)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("task did not reach completed");
}

describe("local server e2e", () => {
  it("runs issue analysis and pr review through the real HTTP server", async () => {
    const harness = await startHarness({
      GITHUB_PAT: "pat",
      LOCAL_LLM_BASE_URL: "https://model.test/v1",
      LOCAL_LLM_MODEL: "test-model",
    });
    const { base, runtime } = harness;

    const initial = await getJson(base, "/repo-rules/global");
    expect(initial.status).toBe(200);
    const saved = await sendJson(base, "/repo-rules/global", "PUT", {
      expectedContentHash: (initial.body as { contentHash: string }).contentHash,
      content: "policy-test-global",
    });
    expect(saved.status).toBe(200);

    const issueTask = await sendJson(base, "/tasks/manual", "POST", {
      repositoryFullName: "octo/demo",
      number: 3,
      taskType: "issue_analysis",
    });
    expect(issueTask.status).toBe(200);
    const issueTaskId = (
      issueTask.body as { task: { id: string; status: string } }
    ).task.id;
    expect(
      (issueTask.body as { task: { status: string } }).task.status,
    ).toBe("queued");

    const repos = await getJson(base, "/repo-rules");
    const id = (repos.body as { items: { id: string }[] }).items[0]!.id;
    const file = await sendJson(base, `/repo-rules/${id}/file`, "PUT", {
      path: "demo.md", content: "policy-test-repository",
    });
    expect(file.status).toBe(200);
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    const issueDetail = await waitForCompleted(base, issueTaskId);
    expect(harness.modelRequests[0]).toContain("policy-test-global");
    expect(harness.modelRequests[0]).toContain("policy-test-repository");
    expect(issueDetail.result).not.toBeNull();
    expect(issueDetail.publications.map((item) => item.channel)).toContain(
      "github_issue_comment",
    );

    const issueResults = await getJson(base, "/results?type=issue&limit=10");
    expect(issueResults.status).toBe(200);
    const issueItems = (
      issueResults.body as {
        items: {
          subjectNumber: number;
          repositoryFullName: string;
          published: boolean;
        }[];
      }
    ).items;
    expect(
      issueItems.some(
        (item) =>
          item.subjectNumber === 3 &&
          item.repositoryFullName === "octo/demo" &&
          item.published,
      ),
    ).toBe(true);

    const bySubject = await getJson(base, "/results/issue/3");
    expect(bySubject.status).toBe(200);
    expect(
      (bySubject.body as { items: unknown[] }).items.length,
    ).toBeGreaterThan(0);

    // ---- PR review：同一套 GitHub/模型 stub ----
    const disabled = await sendJson(base, `/repositories/${id}/settings`, "PUT", {
      key: "repo_rules_enabled", value: "false",
    });
    expect(disabled.status).toBe(200);
    harness.modelRequests.length = 0;
    const prTask = await sendJson(base, "/tasks/manual", "POST", {
      repositoryFullName: "octo/demo",
      number: 7,
      taskType: "pr_review",
    });
    expect(prTask.status).toBe(200);
    const prTaskId = (prTask.body as { task: { id: string } }).task.id;
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    const prDetail = await waitForCompleted(base, prTaskId);
    expect(harness.modelRequests[0]).toContain("policy-test-global");
    expect(harness.modelRequests[0]).not.toContain("policy-test-repository");
    expect(prDetail.result).not.toBeNull();
    expect(prDetail.publications.map((item) => item.channel)).toContain(
      "github_pull_request_review",
    );

    const prResults = await getJson(base, "/results?type=pr");
    expect(prResults.status).toBe(200);
    expect(
      (prResults.body as { items: { subjectNumber: number }[] }).items.some(
        (item) => item.subjectNumber === 7,
      ),
    ).toBe(true);

    // ---- 事件流 ----
    const poll = await getJson(base, "/events/poll?limit=100");
    expect(poll.status).toBe(200);
    const eventTypes = (
      poll.body as { events: { eventType: string }[] }
    ).events.map((event) => event.eventType);
    expect(eventTypes).toContain("task.created");
    expect(eventTypes).toContain("task.completed");

    // ---- /runtime/status.lastRunAt ----
    const runtimeStatus = await getJson(base, "/runtime/status");
    expect(runtimeStatus.status).toBe(200);
    const analysisWorker = (
      runtimeStatus.body as {
        workers: { analysis: { lastRunAt: string | null } };
      }
    ).workers.analysis;
    expect(typeof analysisWorker.lastRunAt).toBe("string");
    expect(Number.isNaN(Date.parse(String(analysisWorker.lastRunAt)))).toBe(
      false,
    );

    // ---- 日志 ----
    const logs = await getJson(base, "/logs?history=1&limit=20");
    expect(logs.status).toBe(200);
    expect(
      (logs.body as { events: { taskId: string }[] }).events.length,
    ).toBeGreaterThan(0);
  });

  it("includes local rules in expert requests and the single reviewer fallback", async () => {
    const { base, runtime, modelRequests } = await startHarness({
      GITHUB_PAT: "pat",
      LOCAL_LLM_BASE_URL: "https://model.test/v1",
      LOCAL_LLM_MODEL: "test-model",
    });
    const initial = await getJson(base, "/repo-rules/global");
    const saved = await sendJson(base, "/repo-rules/global", "PUT", {
      expectedContentHash: (initial.body as { contentHash: string }).contentHash,
      content: "expert-policy-test",
    });
    expect(saved.status).toBe(200);
    const team = await sendJson(base, "/settings", "PUT", {
      key: "agent_team_enabled", value: "true",
    });
    expect(team.status).toBe(200);
    const task = await sendJson(base, "/tasks/manual", "POST", {
      repositoryFullName: "octo/demo", number: 7, taskType: "pr_review",
    });
    expect(task.status).toBe(200);
    expect(await runtime.runWorkerOnce("analysis")).toBe(true);
    await waitForCompleted(base, (task.body as { task: { id: string } }).task.id);
    // 模拟模型只识别单模型审查契约，专家结果不合格时将回退。
    const reviews = modelRequests.filter((body) => body.includes("Pull Request #7"));
    expect(reviews.length).toBeGreaterThan(1);
    for (const request of reviews) expect(request).toContain("expert-policy-test");
    expect(reviews.at(-1)).toContain("pr-review/v1");
  });

  it("serves repositories, providers, scans and logs endpoints", async () => {
    const harness = await startHarness({
      GITHUB_PAT: "pat",
      CREDENTIAL_MASTER_KEY: Buffer.alloc(32, 7).toString("base64"),
    });
    const { base } = harness;

    const added = await sendJson(base, "/repositories", "POST", {
      fullName: "octo/scan",
    });
    expect(added.status).toBe(200);
    const addedBody = added.body as {
      status: string;
      created: boolean;
      repository: { id: string; fullName: string; scanEnabled: boolean };
    };
    expect(addedBody.status).toBe("ok");
    expect(addedBody.created).toBe(true);
    expect(addedBody.repository.scanEnabled).toBe(true);

    const repoList = await getJson(base, "/repositories");
    expect(repoList.status).toBe(200);
    const repoListBody = repoList.body as {
      githubConfigured: boolean;
      items: {
        id: string;
        fullName: string;
        scan: { enabled: boolean };
      }[];
    };
    expect(repoListBody.githubConfigured).toBe(true);
    const scanRepo = repoListBody.items.find(
      (item) => item.fullName === "octo/scan",
    );
    expect(scanRepo?.scan.enabled).toBe(true);

    const disabled = await sendJson(
      base,
      `/repositories/${encodeURIComponent(addedBody.repository.id)}`,
      "PATCH",
      { enabled: false },
    );
    expect(disabled.status).toBe(200);
    expect((disabled.body as { enabled: boolean }).enabled).toBe(false);

    const config = await getJson(base, "/scans/config");
    expect(config.status).toBe(200);
    const configBody = config.body as {
      enabled: boolean;
      items: {
        repositoryId: string;
        enabled: boolean;
        maxIssues: number;
        intervalMinutes: number;
      }[];
    };
    expect(configBody.enabled).toBe(true);
    expect(
      configBody.items.find(
        (item) => item.repositoryId === addedBody.repository.id,
      )?.enabled,
    ).toBe(false);

    const updated = await sendJson(base, "/scans/config", "PUT", {
      repositoryId: addedBody.repository.id,
      maxIssues: 7,
      intervalMinutes: 60,
    });
    expect(updated.status).toBe(200);
    const configAfter = await getJson(base, "/scans/config");
    const repoConfig = (
      configAfter.body as {
        items: {
          repositoryId: string;
          enabled: boolean;
          maxIssues: number;
          intervalMinutes: number;
        }[];
      }
    ).items.find((item) => item.repositoryId === addedBody.repository.id);
    expect(repoConfig?.maxIssues).toBe(7);
    expect(repoConfig?.intervalMinutes).toBe(60);

    const global = await sendJson(base, "/scans/config", "PUT", {
      enabled: false,
    });
    expect(global.status).toBe(200);
    expect(
      ((await getJson(base, "/scans/config")).body as { enabled: boolean })
        .enabled,
    ).toBe(false);

    const runs = await getJson(base, "/scans/runs?limit=10");
    expect(runs.status).toBe(200);
    expect((runs.body as { items: unknown[] }).items).toEqual([]);

    // ---- providers：密钥只加密落库，绝不回显 ----
    const saved = await sendJson(base, "/providers", "POST", {
      provider: "local",
      baseUrl: "https://model.test/v1",
      model: "test-model",
      apiKey: "sk-super-secret",
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      status: "ok",
      provider: "local",
      accountName: "local-main",
      model: "test-model",
    });

    const providers = await getJson(base, "/providers");
    expect(providers.status).toBe(200);
    expect(providers.text).not.toContain("sk-super-secret");
    const providersBody = providers.body as {
      policies: {
        role: string;
        candidates: { provider: string; model: string }[];
      }[];
      accounts: {
        provider: string;
        name: string;
        baseUrl: string;
        available: boolean;
      }[];
    };
    expect(providersBody.accounts).toContainEqual({
      provider: "local",
      name: "local-main",
      baseUrl: "https://model.test/v1",
      available: true,
    });
    expect(
      providersBody.policies.find((policy) => policy.role === "issue_analysis")
        ?.candidates[0],
    ).toMatchObject({ provider: "local", model: "test-model" });

    const removed = await sendJson(base, "/providers/delete", "POST", {
      provider: "local",
      accountName: "local-main",
    });
    expect(removed.status).toBe(200);
    const afterDelete = await getJson(base, "/providers");
    expect((afterDelete.body as { accounts: unknown[] }).accounts).toEqual([]);

    // ---- logs：手动入队产生 task.created ----
    const queued = await sendJson(base, "/tasks/manual", "POST", {
      repositoryFullName: "octo/scan",
      number: 1,
      taskType: "issue_analysis",
    });
    expect(queued.status).toBe(200);
    const logs = await getJson(base, "/logs");
    expect(logs.status).toBe(200);
    const logsBody = logs.body as {
      events: { eventType: string }[];
      deliveries: unknown[];
    };
    expect(logsBody.events[0]?.eventType).toBe("task.created");
    expect(logsBody.deliveries).toEqual([]);
  });
});
