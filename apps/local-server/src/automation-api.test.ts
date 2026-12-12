/**
 * 本地自动化与工作台：路由挂载、角色权限、自动修复落库与报告读取。
 * 说明：自动化/工作台写动作需要 util-linux 的 flock（Linux/WSL）；
 * Windows 上跑不了完整规则执行链，相关用例在那里自动跳过。
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { users, userSessions } from "@apertureprism/database/sqlite/schema";
import {
  createLocalRuntime,
  type LocalRuntime,
} from "./runtime.js";
import { createLocalServer, type LocalServer } from "./server.js";
import { setSetting, upsertSubjectResult } from "./local-store.js";
import {
  AUTO_FIX_SETTING_KEY,
  createLocalAutomation,
  createLocalWorkbench,
  createLocalWorkbenchPort,
  findLocalFinding,
  listLocalFindings,
  localAgentActor,
  localAutomationDataDirectory,
  localWorkbenchDataDirectory,
  renderLocalReport,
} from "./automation-api.js";

const TOKEN = "automation-token";
const REPOSITORY = "octo/demo";
const PR_NUMBER = 12;
const HEAD = "a".repeat(40);

type Harness = {
  dir: string;
  runtime: LocalRuntime;
  server: LocalServer;
  base: string;
  findingId: string;
};

const harnesses: Harness[] = [];

const REVIEW = {
  contractVersion: "pr-review/v1",
  summary: "发现一处缺权限检查",
  changedFileCount: 1,
  additions: 2,
  deletions: 1,
  overallTone: "comment",
  findings: [
    {
      rule: "auth",
      severity: "high",
      impact: "越权访问",
      file: "src/a.ts",
      afterLine: 10,
      message: "缺少权限检查",
    },
  ],
};

async function start(): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "aprism-local-automation-"));
  const runtime = createLocalRuntime({ dataDir: dir, env: {} });
  const server = createLocalServer(
    { host: "127.0.0.1", port: 0, dataDir: dir, token: TOKEN },
    runtime,
  );
  const { port } = await server.start();
  const { db, store } = runtime.database();
  const task = await store.enqueue({
    taskType: "pr_review",
    subjectNumber: PR_NUMBER,
    subjectRevision: HEAD,
    policyVersion: "pr-review/v1",
    dedupeKey: `pr-review:${HEAD}`,
    payload: { repositoryFullName: REPOSITORY },
  });
  await upsertSubjectResult(db, {
    taskId: task.id,
    subjectType: "pr",
    subjectNumber: PR_NUMBER,
    repositoryFullName: REPOSITORY,
    revision: HEAD,
    result: REVIEW,
    published: true,
  });
  const findings = await listLocalFindings(db, REPOSITORY);
  const harness = {
    dir,
    runtime,
    server,
    base: `http://127.0.0.1:${port}`,
    findingId: findings.items[0]!.id,
  };
  harnesses.push(harness);
  return harness;
}

/** 直接写入账号与会话，模拟 GitHub 设备码登录后的角色。 */
async function addSession(
  runtime: LocalRuntime,
  login: string,
  role: "member" | "readonly",
): Promise<string> {
  const { db } = runtime.database();
  const token = `aps_${login}`;
  const now = new Date();
  await db.insert(users).values({
    id: `user-${login}`,
    login,
    displayName: login,
    isAdmin: false,
    isReadOnly: role === "readonly",
    createdAt: now,
    updatedAt: now,
  });
  await db.insert(userSessions).values({
    id: `session-${login}`,
    userLogin: login,
    tokenHash: createHash("sha256").update(token).digest("hex"),
    authMethod: "github",
    issuedAt: now,
    expiresAt: new Date(now.getTime() + 60_000),
    lastSeenAt: now,
  });
  return token;
}

function getJson(url: string, token = TOKEN): Promise<Response> {
  return fetch(url, { headers: { authorization: `Bearer ${token}` } });
}

function postJson(
  url: string,
  body: unknown,
  token = TOKEN,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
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

describe("本地自动化与工作台", () => {
  it("挂载 /api/automation 与 /api/workbench，未授权返回 401", async () => {
    const harness = await start();
    const unauthorized = await fetch(
      `${harness.base}/api/automation?action=summary&repository=${REPOSITORY}`,
    );
    expect(unauthorized.status).toBe(401);

    const summary = await getJson(
      `${harness.base}/api/automation?action=summary&repository=${REPOSITORY}`,
    );
    expect(summary.status).toBe(200);
    const body = (await summary.json()) as {
      status: string;
      data: {
        supportedActions: string[];
        viewer: { userId: string; isAdmin: boolean; canWrite: boolean };
      };
    };
    expect(body.status).toBe("ok");
    // 没有 Redis/PostgreSQL 也要能读出能力表。
    expect(body.data.supportedActions).toEqual(
      expect.arrayContaining([
        "audit.record",
        "approval.request",
        "report.create",
        "finding.transition",
        "review.enqueue",
        "merge.request",
      ]),
    );
    expect(body.data.viewer).toMatchObject({
      userId: "local",
      isAdmin: true,
      canWrite: true,
    });

    const workbench = await getJson(
      `${harness.base}/api/workbench/summary?repository=${REPOSITORY}`,
    );
    expect(workbench.status).toBe(200);
  });

  it("数据目录落在 AP_DATA_DIR 下的 automation / workbench", async () => {
    const harness = await start();
    expect(localAutomationDataDirectory(harness.dir)).toBe(
      join(harness.dir, "automation"),
    );
    expect(localWorkbenchDataDirectory(harness.dir)).toBe(
      join(harness.dir, "workbench"),
    );
  });

  it("只读用户写被拒（403），成员写同样被拒，但都能读", async () => {
    const harness = await start();
    const readonlyToken = await addSession(harness.runtime, "viewer", "readonly");
    const memberToken = await addSession(harness.runtime, "member", "member");

    const readonlyWrite = await postJson(
      `${harness.base}/api/automation`,
      {
        action: "rules.create",
        input: {
          repository: REPOSITORY,
          name: "只读不能建",
          actions: [{ kind: "audit.record" }],
        },
      },
      readonlyToken,
    );
    expect(readonlyWrite.status).toBe(403);
    expect(await readonlyWrite.json()).toMatchObject({
      status: "error",
      code: "read_only",
    });

    const memberWrite = await postJson(
      `${harness.base}/api/automation`,
      {
        action: "rules.create",
        input: {
          repository: REPOSITORY,
          name: "成员不能建",
          actions: [{ kind: "audit.record" }],
        },
      },
      memberToken,
    );
    expect(memberWrite.status).toBe(404);

    const memberSummary = await getJson(
      `${harness.base}/api/automation?action=summary&repository=${REPOSITORY}`,
      memberToken,
    );
    expect(memberSummary.status).toBe(200);
    const memberBody = (await memberSummary.json()) as {
      data: { viewer: { isAdmin: boolean; canWrite: boolean } };
    };
    expect(memberBody.data.viewer).toEqual(
      expect.objectContaining({ isAdmin: false, canWrite: false }),
    );
  });

  it("自动修复默认关闭，开启后 findings.transition 写回 SQLite", async () => {
    const harness = await start();
    const { db } = harness.runtime.database();
    const port = createLocalWorkbenchPort({ db });
    const actor = localAgentActor({
      login: "local",
      isAdmin: true,
      isReadOnly: false,
    });

    await expect(
      port.execute(actor, {
        action: "findings.transition",
        input: {
          repository: REPOSITORY,
          id: harness.findingId,
          status: "fixed",
          reason: "自动化修复",
        },
      }),
    ).rejects.toMatchObject({ code: "auto_fix_disabled", status: 409 });
    expect(
      (await findLocalFinding(db, REPOSITORY, harness.findingId))?.finding.status,
    ).toBe("open");

    await setSetting(db, AUTO_FIX_SETTING_KEY, "true");
    const fixed = (await port.execute(actor, {
      action: "findings.transition",
      input: {
        repository: REPOSITORY,
        id: harness.findingId,
        status: "fixed",
        reason: "自动化修复",
      },
    })) as { status: string };
    expect(fixed.status).toBe("fixed");

    const stored = await findLocalFinding(db, REPOSITORY, harness.findingId);
    expect(stored?.finding.status).toBe("fixed");
    const row = stored!.row.result as {
      findings: { status?: string; statusReason?: string }[];
    };
    expect(row.findings[0]).toMatchObject({
      status: "fixed",
      statusReason: "自动化修复",
    });
  });

  it("reports.render 使用本地审查数据", async () => {
    const harness = await start();
    const { db } = harness.runtime.database();
    const report = await renderLocalReport(db, REPOSITORY, "markdown");
    expect(report.format).toBe("markdown");
    expect(report.content).toContain(REPOSITORY);
    expect(report.content).toContain("缺少权限检查");
    const port = createLocalWorkbenchPort({ db });
    const rendered = (await port.execute(
      localAgentActor({ login: "local", isAdmin: true, isReadOnly: false }),
      {
        action: "reports.render",
        input: { repository: REPOSITORY, format: "json" },
      },
    )) as { format: string; content: string };
    expect(rendered.format).toBe("json");
    expect(JSON.parse(rendered.content)).toMatchObject({
      repository: REPOSITORY,
    });
  });

  it("规则试跑可解析本地发现 id 与动作参数（只读、无需 flock）", async () => {
    const harness = await start();
    const preview = await postJson(`${harness.base}/api/automation`, {
      action: "rules.preview",
      input: {
        repository: REPOSITORY,
        rule: {
          name: "自动修复高风险",
          condition: { field: "gate", op: "eq", value: "fail" },
          actions: [
            {
              kind: "finding.transition",
              input: {
                findingId: { $event: "data.findingId" },
                status: "fixed",
              },
            },
            { kind: "review.enqueue" },
          ],
        },
        event: {
          id: "preview-1",
          type: "review.completed",
          repository: REPOSITORY,
          occurredAt: new Date().toISOString(),
          subject: { kind: "pr", number: PR_NUMBER },
          gate: "fail",
          data: { findingId: harness.findingId },
        },
      },
    });
    expect(preview.status).toBe(200);
    const body = (await preview.json()) as {
      data: {
        matched: boolean;
        actions: { kind: string; input: { findingId?: string; status?: string } }[];
      };
    };
    expect(body.data.matched).toBe(true);
    expect(body.data.actions[0]).toMatchObject({
      kind: "finding.transition",
      input: { findingId: harness.findingId, status: "fixed" },
    });
    expect(body.data.actions[1]?.kind).toBe("review.enqueue");
  });

  it("工作台发现来自 SQLite，管理员可处置，非管理员写被拒", async () => {
    const harness = await start();
    const { db } = harness.runtime.database();
    const workbench = createLocalWorkbench({
      dataDirectory: join(harness.dir, "workbench"),
      db,
    });
    const admin = localAgentActor({
      login: "local",
      isAdmin: true,
      isReadOnly: false,
    });
    const listed = (await workbench.execute(admin, {
      action: "findings.list",
      input: { repository: REPOSITORY },
    })) as { items: { id: string; status: string }[] };
    expect(listed.items).toHaveLength(1);
    expect(listed.items[0]).toMatchObject({
      id: harness.findingId,
      status: "open",
    });

    const member = localAgentActor({
      login: "member",
      isAdmin: false,
      isReadOnly: false,
    });
    await expect(
      workbench.execute(member, {
        action: "findings.transition",
        input: {
          repository: REPOSITORY,
          id: harness.findingId,
          status: "fixed",
          reason: "手动处置",
        },
      }),
    ).rejects.toMatchObject({ status: 403 });

    const fixed = (await workbench.execute(admin, {
      action: "findings.transition",
      input: {
        repository: REPOSITORY,
        id: harness.findingId,
        status: "fixed",
        reason: "手动处置",
      },
    })) as { status: string };
    expect(fixed.status).toBe("fixed");
  });

  it("自动修复开关可以通过 /settings 读写", async () => {
    const harness = await start();
    const saved = await fetch(`${harness.base}/settings`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ key: AUTO_FIX_SETTING_KEY, value: "true" }),
    });
    expect(saved.status).toBe(200);
    const listed = (await (
      await getJson(`${harness.base}/settings`)
    ).json()) as { items: { key: string; value: string }[] };
    const setting = listed.items.find((item) => item.key === AUTO_FIX_SETTING_KEY);
    expect(setting?.value).toBe("true");
  });

  const follower = process.platform === "win32" ? it.skip : it;
  follower("自动化规则经 findings.transition 把发现置为 fixed（需要 flock）", async () => {
    const harness = await start();
    const { db } = harness.runtime.database();
    await setSetting(db, AUTO_FIX_SETTING_KEY, "true");
    const workbench = createLocalWorkbench({
      dataDirectory: join(harness.dir, "workbench"),
      db,
    });
    const automation = createLocalAutomation({
      db,
      dataDirectory: join(harness.dir, "automation"),
      workbench,
      enqueueTask: async () => {
        throw new Error("unexpected enqueue");
      },
    });
    const actor = localAgentActor({
      login: "local",
      isAdmin: true,
      isReadOnly: false,
    });
    const rule = (await automation.execute(actor, {
      action: "rules.create",
      input: {
        repository: REPOSITORY,
        name: "自动修复高风险",
        condition: { field: "gate", op: "eq", value: "fail" },
        actions: [
          {
            kind: "finding.transition",
            input: {
              findingId: { $event: "data.findingId" },
              status: "fixed",
              reason: "自动化自动修复",
            },
          },
        ],
      },
    })) as { id: string };
    const dispatched = (await automation.execute(actor, {
      action: "events.dispatch",
      input: {
        repository: REPOSITORY,
        event: {
          id: "event-1",
          type: "review.completed",
          repository: REPOSITORY,
          occurredAt: new Date().toISOString(),
          subject: { kind: "pr", number: PR_NUMBER },
          gate: "fail",
          data: { findingId: harness.findingId },
        },
      },
    })) as { runs: { state: string; ruleId: string }[] };
    expect(dispatched.runs[0]).toMatchObject({ state: "completed", ruleId: rule.id });
    expect(
      (await findLocalFinding(db, REPOSITORY, harness.findingId))?.finding.status,
    ).toBe("fixed");
  });
});
