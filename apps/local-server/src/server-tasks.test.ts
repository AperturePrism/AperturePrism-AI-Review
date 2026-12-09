import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLocalServer } from "./server.js";
import type {
  LocalServer,
  LocalServerOptions,
  LocalServerRuntime,
} from "./server.js";
import type { RuntimeStatus, WorkerStatus } from "./runtime.js";
import type { ListEventsResult } from "@apertureprism/database/sqlite/task-store";

const DATA_DIR = join(tmpdir(), "aprism-local-server-tasks-test");
const TOKEN = "test-token";

function worker(overrides: Partial<WorkerStatus> = {}): WorkerStatus {
  return {
    enabled: true,
    intervalMs: 5000,
    running: false,
    runs: 0,
    lastStartedAt: null,
    lastFinishedAt: null,
    lastRunAt: null,
    lastError: null,
    ...overrides,
  };
}

function status(): RuntimeStatus {
  return {
    startedAt: "2026-12-07T00:00:00.000Z",
    database: { file: join(DATA_DIR, "app.db"), ready: true },
    workers: { analysis: worker(), scan: worker(), index: worker() },
  };
}

function stubRuntime(): LocalServerRuntime {
  return {
    status,
    listEvents: async (): Promise<ListEventsResult> => ({
      events: [],
      nextCursor: null,
      hasMore: false,
    }),
    enqueueManualTask: async (input) => ({
      outcome: "created",
      id: "task-1",
      taskType: input.taskType,
      repositoryId: "repo-1",
      repositoryFullName: input.repositoryFullName ?? "octo/demo",
      subjectNumber: input.number,
      subjectRevision: "rev-1",
      status: "queued",
    }),
    listTasks: async () => ({ items: [] }),
    getTaskDetail: async (taskId) =>
      taskId === "task-1" ? { id: taskId, result: null } : null,
    integrationsStatus: async () => ({
      github: { configured: false, mode: "pat" },
      model: {
        configured: false,
        source: null,
        provider: null,
        model: null,
        missing: ["LOCAL_LLM_MODEL"],
      },
      embedding: { configured: false, model: null },
    }),
  };
}

describe("local server task routes", () => {
  const servers: LocalServer[] = [];

  async function start(runtime = stubRuntime()): Promise<string> {
    const options: LocalServerOptions = {
      host: "127.0.0.1",
      port: 0,
      dataDir: DATA_DIR,
      token: TOKEN,
    };
    const server = createLocalServer(options, runtime);
    servers.push(server);
    const { port } = await server.start();
    return `http://127.0.0.1:${port}`;
  }

  function authHeaders(): Record<string, string> {
    return {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };
  }

  afterEach(async () => {
    await Promise.all(servers.map((server) => server.close()));
    servers.length = 0;
  });

  it("creates a manual task through POST /tasks/manual", async () => {
    const base = await start();
    const response = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        repositoryFullName: "octo/demo",
        number: 3,
        taskType: "issue_analysis",
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      status: string;
      task: { id: string; taskType: string };
    };
    expect(body.status).toBe("ok");
    expect(body.task.id).toBe("task-1");
    expect(body.task.taskType).toBe("issue_analysis");
  });

  it("requires auth and application/json for the write endpoint", async () => {
    const base = await start();
    const unauth = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);

    const wrongType = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" },
      body: "{}",
    });
    expect(wrongType.status).toBe(415);

    const invalidJson = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: authHeaders(),
      body: "{",
    });
    expect(invalidJson.status).toBe(400);
    expect((await invalidJson.json()) as { reason: string }).toEqual({
      status: "error",
      reason: "invalid_json",
    });
  });

  it("validates the manual task body", async () => {
    const base = await start();
    const badType = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        repositoryFullName: "octo/demo",
        number: 1,
        taskType: "unknown",
      }),
    });
    expect(badType.status).toBe(400);

    const badNumber = await fetch(`${base}/tasks/manual`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        repositoryId: "repo-1",
        number: 0,
        taskType: "pr_review",
      }),
    });
    expect(badNumber.status).toBe(400);
  });

  it("lists tasks, shows details and integration status", async () => {
    const base = await start();
    const list = await fetch(`${base}/tasks?status=queued&limit=10`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(list.status).toBe(200);
    expect((await list.json()) as { items: unknown[] }).toEqual({ items: [] });

    const detail = await fetch(`${base}/tasks/task-1`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(detail.status).toBe(200);

    const missing = await fetch(`${base}/tasks/nope`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(missing.status).toBe(404);

    const integrations = await fetch(`${base}/integrations/status`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(integrations.status).toBe(200);
    const body = (await integrations.json()) as {
      github: { configured: boolean };
      model: { configured: boolean };
    };
    expect(body.github.configured).toBe(false);
    expect(body.model.configured).toBe(false);
  });

  it("rejects unsupported status filters", async () => {
    const base = await start();
    const response = await fetch(`${base}/tasks?status=unknown`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(400);
    expect((await response.json()) as { reason: string }).toEqual({
      status: "error",
      reason: "invalid_status",
    });
  });
});
