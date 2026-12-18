/**
 * 预览用 mock 后端：仅由 vite.preview.config.mjs 加载，不进入生产构建。
 * 提供登录、任务队列/详情、仓库列表、工作台趋势等 M1 代表页面所需的最小 API 数据。
 */

const ACCOUNT = {
  login: "preview-admin",
  displayName: "预览管理员",
  isAdmin: true,
  isReadOnly: false,
  hasPassword: true,
  authMethod: "oauth",
};

const REPOS = ["acme/prism-demo", "acme/aperture-web", "mjy/github-actions"];

function iso(minutesAgo) {
  return new Date(Date.now() - minutesAgo * 60_000).toISOString();
}

const TASKS = [
  { id: "task-203-pr", taskType: "pr_review", repositoryId: "repo-1", subjectNumber: 203, subjectRevision: "6fb4b2d", policyVersion: "pr-review-v2", status: "running", priority: 10, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(18), updatedAt: iso(1) },
  { id: "task-204-pr", taskType: "pr_review", repositoryId: "repo-1", subjectNumber: 204, subjectRevision: "fda9585", policyVersion: "pr-review-v2", status: "queued", priority: 10, attemptCount: 0, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(9), updatedAt: iso(2) },
  { id: "task-199-issue", taskType: "issue_analysis", repositoryId: "repo-1", subjectNumber: 199, subjectRevision: "rev-8a1", policyVersion: "issue-analysis-v1", status: "publishing", priority: 5, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(32), updatedAt: iso(3) },
  { id: "task-198-issue", taskType: "issue_analysis", repositoryId: "repo-1", subjectNumber: 198, subjectRevision: "rev-7c4", policyVersion: "issue-analysis-v1", status: "completed", priority: 5, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(140), updatedAt: iso(21) },
  { id: "task-192-issue", taskType: "issue_analysis", repositoryId: "repo-1", subjectNumber: 192, subjectRevision: "rev-5b2", policyVersion: "issue-analysis-v1", status: "failed", priority: 0, attemptCount: 3, maxAttempts: 3, lastErrorCategory: "provider_timeout", createdAt: iso(300), updatedAt: iso(64) },
  { id: "task-190-pr", taskType: "pr_review", repositoryId: "repo-1", subjectNumber: 190, subjectRevision: "9a0c1e2", policyVersion: "pr-review-v1", status: "retry_wait", priority: 0, attemptCount: 2, maxAttempts: 3, lastErrorCategory: "github_rate_limited", createdAt: iso(260), updatedAt: iso(12) },
  { id: "task-188-issue", taskType: "issue_analysis", repositoryId: "repo-2", subjectNumber: 188, subjectRevision: "rev-3d0", policyVersion: "issue-analysis-v1", status: "canceled", priority: 0, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(400), updatedAt: iso(180) },
  { id: "task-idx", taskType: "repository_index", repositoryId: "repo-1", subjectNumber: null, subjectRevision: "main@c0ffee", policyVersion: "repo-index-v1", status: "leased", priority: 1, attemptCount: 1, maxAttempts: 2, lastErrorCategory: null, createdAt: iso(6), updatedAt: iso(4) },
  { id: "task-181-pr", taskType: "pr_review", repositoryId: "repo-2", subjectNumber: 181, subjectRevision: "beef123", policyVersion: "pr-review-v2", status: "completed", priority: 0, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(700), updatedAt: iso(520) },
  { id: "task-176-issue", taskType: "issue_analysis", repositoryId: "repo-2", subjectNumber: 176, subjectRevision: "rev-1f9", policyVersion: "issue-analysis-v1", status: "failed", priority: 0, attemptCount: 2, maxAttempts: 3, lastErrorCategory: "schema_invalid", createdAt: iso(1100), updatedAt: iso(940) },
  { id: "task-170-pr", taskType: "pr_review", repositoryId: "repo-3", subjectNumber: 170, subjectRevision: "77ab0d", policyVersion: "pr-review-v1", status: "completed", priority: 0, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(1600), updatedAt: iso(1500) },
  { id: "task-165-issue", taskType: "issue_analysis", repositoryId: "repo-3", subjectNumber: 165, subjectRevision: "rev-0aa", policyVersion: "issue-analysis-v1", status: "completed", priority: 0, attemptCount: 1, maxAttempts: 3, lastErrorCategory: null, createdAt: iso(2200), updatedAt: iso(2100) },
];

const TASK_DETAIL = {
  ...TASKS[0],
  payload: { repositoryFullName: "acme/prism-demo", subjectNumber: 203, headSha: "6fb4b2d" },
  timeline: [
    { eventType: "task.created", data: { source: "webhook", delivery: "wh-9f2c" }, createdAt: iso(18) },
    { eventType: "task.leased", data: { workerId: "worker-01", leaseSeconds: 600 }, createdAt: iso(15) },
    { eventType: "task.started", data: { attempt: 1 }, createdAt: iso(14) },
    { eventType: "task.analysis_usage", data: { model: "deepseek-chat", provider: "deepseek", durationMs: 18432, inputTokens: 21450, outputTokens: 1680 }, createdAt: iso(10) },
    { eventType: "task.publishing", data: { channel: "github_pull_request_review" }, createdAt: iso(2) },
  ],
  attempts: [
    { attemptNumber: 1, workerId: "worker-01", startedAt: iso(14), finishedAt: null, errorCategory: null },
  ],
  publications: [
    { channel: "check_run", externalObjectId: "33912004418", createdAt: iso(4) },
    { channel: "github_pull_request_review", externalObjectId: "2044881123", createdAt: iso(3) },
  ],
};

const WORKBENCH_SUMMARY = {
  repository: "acme/prism-demo",
  policies: 4,
  activePolicies: 2,
  baselines: 3,
  findings: 28,
  openFindings: 9,
  suppressedFindings: 3,
  batches: 6,
  runningBatches: 1,
  pendingFeedback: 2,
  budgetAmountMicros: 50_000_000,
  spentAmountMicros: 12_340_000,
  severity: { critical: 1, high: 3, medium: 4, low: 1, info: 0 },
  gate: {
    repository: "acme/prism-demo",
    decision: "warn",
    policyId: "policy-default",
    policyVersion: 1,
    baselineId: "baseline-1",
    checks: [
      { name: "新增高危发现", decision: "warn", message: "一个新增高危发现阻止合入（已降级为提醒）", findingIds: ["f-1"] },
      { name: "权限检查", decision: "pass", message: "未发现权限相关回归", findingIds: [] },
    ],
    counts: { total: 9, new: 1, existing: 5, suppressed: 1, resolved: 5 },
    evaluatedAt: iso(30),
  },
};

function buildTrends(days) {
  const daily = [];
  const total = Math.min(days, 30);
  const start = new Date(Date.UTC(2026, 11, 17 - total + 1));
  const reviews = [3, 2, 0, 4, 3, 1, 0, 2, 5, 3, 2, 1, 0, 0, 3, 4, 2, 3, 1, 2, 0, 1, 3, 2, 4, 3, 2, 1, 2, 3];
  for (let i = 0; i < total; i++) {
    const d = new Date(start.getTime() + i * 86_400_000);
    const r = reviews[i % reviews.length];
    daily.push({
      date: d.toISOString().slice(0, 10),
      reviews: r,
      imported: r * 2 + (i % 3),
      resolved: Math.max(0, r - 1),
      gatePass: Math.max(0, r - 1),
      gateWarn: r > 0 ? 1 : 0,
      gateFail: 0,
    });
  }
  return {
    repository: "acme/prism-demo",
    since: start.toISOString(),
    until: new Date(start.getTime() + total * 86_400_000).toISOString(),
    daily,
    rules: [
      { ruleId: "security/sql-injection", open: 2, fixed: 5, falsePositive: 0, acceptedRisk: 0, feedback: 4, usefulFeedback: 3, medianFixHours: 12.5 },
      { ruleId: "correctness/null-deref", open: 3, fixed: 9, falsePositive: 1, acceptedRisk: 1, feedback: 6, usefulFeedback: 5, medianFixHours: 6.2 },
      { ruleId: "performance/n-plus-one", open: 1, fixed: 2, falsePositive: 2, acceptedRisk: 0, feedback: 3, usefulFeedback: 1, medianFixHours: 30 },
      { ruleId: "style/no-unused-export", open: 0, fixed: 1, falsePositive: 4, acceptedRisk: 0, feedback: 4, usefulFeedback: 0, medianFixHours: null },
      { ruleId: "api/breaking-change", open: 3, fixed: 0, falsePositive: 0, acceptedRisk: 2, feedback: 1, usefulFeedback: 1, medianFixHours: null },
    ],
    owners: [
      { assignee: "mjy1113451", open: 4, critical: 1, high: 2, oldestDays: 18 },
      { assignee: "coldbreeze", open: 3, critical: 0, high: 1, oldestDays: 9 },
      { assignee: "", open: 2, critical: 0, high: 0, oldestDays: 41 },
    ],
    aging: { under7Days: 4, days7To30: 3, days30To90: 2, over90Days: 0 },
    totals: {
      reviews: 67,
      imported: 140,
      resolved: 48,
      failRate: 1 / 3,
      fixedFindings: 48,
      reopenedFindings: 3,
    },
  };
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(payload);
}

export function previewMockPlugin() {
  return {
    name: "apertureprism-preview-mock",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? "/", "http://localhost");
        const path = url.pathname;
        const method = (req.method ?? "GET").toUpperCase();

        // SSE：只保活连接，让顶栏状态胶囊显示「实时连接」。
        if (path === "/events") {
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream");
          res.setHeader("cache-control", "no-cache");
          res.setHeader("connection", "keep-alive");
          res.write(": preview stream\n\n");
          const timer = setInterval(() => res.write(": ping\n\n"), 15_000);
          req.on("close", () => clearInterval(timer));
          return;
        }

        if (path === "/auth/status") {
          return sendJson(res, 200, { oauthConfigured: true });
        }
        if (path === "/auth/login" && method === "GET") {
          res.statusCode = 302;
          res.setHeader("location", "/#/?token=preview-token");
          return res.end();
        }
        if (path === "/auth/login" && method === "POST") {
          return sendJson(res, 200, { status: "ok", token: "preview-token", user: ACCOUNT });
        }
        if (path === "/auth/me") {
          const auth = req.headers.authorization ?? "";
          if (auth !== "Bearer preview-token") {
            return sendJson(res, 401, { reason: "unauthorized" });
          }
          return sendJson(res, 200, ACCOUNT);
        }
        if (path === "/auth/logout") {
          return sendJson(res, 200, { status: "ok" });
        }
        if (path === "/setup/status") {
          return sendJson(res, 200, {
            database: { ok: true, tablesReady: 14, tablesTotal: 14 },
            provider: { count: 1, providerKey: "deepseek", model: "deepseek-chat" },
            policies: { count: 2, required: 1 },
            githubWebhookConfigured: true,
            githubAppConfigured: true,
            oauthConfigured: true,
            embeddingConfigured: false,
            initialized: true,
          });
        }

        if (path === "/summary") {
          const byStatus = {};
          const byType = {};
          for (const t of TASKS) {
            byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
            byType[t.taskType] = (byType[t.taskType] ?? 0) + 1;
          }
          return sendJson(res, 200, {
            tasks: { total: TASKS.length, byStatus, byType },
            results: { issue: 9, pr: 12 },
          });
        }
        if (path === "/health/live") return sendJson(res, 200, { status: "ok" });
        if (path === "/health/ready") {
          return sendJson(res, 200, {
            status: "ok",
            dependencies: {
              database: { name: "PostgreSQL", status: "ok" },
              redis: { name: "Redis", status: "ok" },
            },
          });
        }

        if (path === "/tasks" && method === "GET") {
          const limit = Number(url.searchParams.get("limit") ?? 50);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const items = TASKS.slice(offset, offset + limit);
          const next = offset + limit < TASKS.length ? offset + limit : undefined;
          return sendJson(res, 200, next === undefined ? { items } : { items, nextOffset: next });
        }
        if (path === "/tasks/check-run") {
          return sendJson(res, 200, {
            status: "ok",
            present: true,
            checkRun: {
              id: 33912004418,
              status: "completed",
              conclusion: "success",
              title: "AI Review",
              htmlUrl: "https://github.com/acme/prism-demo/pull/203/checks",
            },
          });
        }
        if (path.startsWith("/tasks/") && path !== "/tasks/rerun" && path !== "/tasks/cancel" && path !== "/tasks/manual") {
          const id = decodeURIComponent(path.slice("/tasks/".length));
          if (id === "task-203-pr") return sendJson(res, 200, TASK_DETAIL);
          const found = TASKS.find((t) => t.id === id);
          if (!found) return sendJson(res, 404, { reason: "not found" });
          return sendJson(res, 200, {
            ...found,
            payload: { repositoryFullName: REPOS[0], subjectNumber: found.subjectNumber },
            timeline: [
              { eventType: "task.created", data: { source: "webhook" }, createdAt: found.createdAt },
              { eventType: "task.started", data: { attempt: 1 }, createdAt: found.createdAt },
              { eventType: "task.completed", data: { result: "ok" }, createdAt: found.updatedAt },
            ],
            attempts: [
              { attemptNumber: 1, workerId: "worker-01", startedAt: found.createdAt, finishedAt: found.updatedAt, errorCategory: found.lastErrorCategory },
            ],
            publications: [],
          });
        }

        if (path === "/scans/config" && method === "GET") {
          return sendJson(res, 200, {
            enabled: true,
            items: REPOS.map((fullName, i) => {
              const [owner, name] = fullName.split("/");
              return { repositoryId: `repo-${i + 1}`, owner, name, fullName, installed: true, enabled: true, intervalMinutes: 60, maxIssues: 20, maxPrs: 20, autoAnalyzeIssues: true, autoAnalyzePrs: true, createTrackingIssues: false, updatedAt: iso(60 * 24 * 3) };
            }),
          });
        }
        if (path === "/scans/config" && method === "PUT") {
          return sendJson(res, 200, { status: "ok" });
        }
        if (path === "/scans/run" && method === "POST") {
          return sendJson(res, 200, { status: "ok" });
        }
        if (path === "/scans/runs" && method === "GET") {
          return sendJson(res, 200, {
            items: [
              { id: "scan-1", repositoryId: "repo-1", repositoryFullName: REPOS[0], startedAt: iso(30), finishedAt: iso(29), status: "completed", trigger: "scheduled", scannedIssues: 6, scannedPrs: 4, createdIssueTasks: 2, createdPrTasks: 1, createdTrackingIssues: 0, skipped: 1, error: null },
            ],
          });
        }

        if (path === "/repositories" && method === "GET") {
          return sendJson(res, 200, {
            items: REPOS.map((fullName, i) => {
              const [owner, name] = fullName.split("/");
              return {
                id: `repo-${i + 1}`,
                owner,
                name,
                fullName,
                taskCount: 12 - i * 3,
                resultCount: 9 - i * 2,
                createdAt: iso(60 * 24 * 30),
              };
            }),
            githubConfigured: true,
          });
        }

        if (path === "/repositories/sync" && method === "POST") {
          return sendJson(res, 200, { synced: 3, installations: 1, errors: 0, scanned: true });
        }

        if (path === "/repositories/issues" && method === "GET") {
          return sendJson(res, 200, {
            items: [
              { number: 203, title: "fix(desktop): 内嵌 Node 启动注入 LD_LIBRARY_PATH 与诊断信息", state: "open", type: "pr" },
              { number: 42, title: "示例 Issue：审查队列偶发重复入队", state: "open", type: "issue" },
            ],
          });
        }

        if (/^\/repositories\/[^/]+\/settings$/.test(path) && method === "GET") {
          return sendJson(res, 200, {
            items: [
              { key: "review.autoReview", label: "自动审查", kind: "boolean", value: "true", overridden: false, globalValue: "true", defaultValue: "false", hint: "收到 Webhook 后自动创建审查任务。" },
              { key: "review.commentLanguage", label: "评论语言", kind: "enum", value: "zh", overridden: false, globalValue: "zh", defaultValue: "zh", options: ["zh", "en"], hint: "发布到 GitHub 的评论语言。" },
              { key: "review.maxFiles", label: "单次最大文件数", kind: "string", value: "", overridden: false, globalValue: "30", defaultValue: "20", hint: "超过后仅做摘要审查。" },
            ],
          });
        }

        if (/^\/repositories\/[^/]+\/settings$/.test(path) && method === "PUT") {
          return sendJson(res, 200, { status: "ok" });
        }

        if (path === "/tasks/manual" && method === "POST") {
          return sendJson(res, 200, { outcome: "created", taskId: "task-preview-1", taskStatus: "queued" });
        }

        if (path === "/api/workbench/summary") {
          return sendJson(res, 200, WORKBENCH_SUMMARY);
        }
        if (path === "/api/workbench/trends") {
          const days = Number(url.searchParams.get("days") ?? 30);
          return sendJson(res, 200, buildTrends(days));
        }

        next();
      });
    },
  };
}