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


/* ---------------- 页面展示用示例数据（仅预览环境） ---------------- */

const SETTING_META = {
  issue_deep_analysis: { label: "Issue 深度分析（读取源码）", kind: "boolean", value: "true", hint: "开启后分析会读取仓库源码，定位到文件与行号；成本更高。" },
  issue_vision_enabled: { label: "识别 Issue 截图", kind: "boolean", value: "true", hint: "允许模型读取 Issue 中的图片内容。" },
  issue_prompt_version: { label: "Issue 分析 Prompt 版本", kind: "enum", value: "v3", options: ["v1", "v2", "v3"], hint: "切换后仅影响之后创建的分析任务。" },
  issue_prompt_mode: { label: "Prompt 模式", kind: "enum", value: "detailed", options: ["concise", "detailed"], hint: "详细模式输出更多排查步骤与依据。" },
  issue_reanalyze_min_change: { label: "重分析最小变更量", kind: "number", value: "15", hint: "Issue 更新幅度低于该值时跳过重新分析（百分比）。" },
  issue_auto_assign: { label: "自动指派负责人", kind: "boolean", value: "false", hint: "根据分析结果自动指派 Issue 负责人。" },
  issue_assignee: { label: "默认负责人", kind: "string", value: "mjy1113451", hint: "无法推断时使用的兜底负责人。" },
  issue_rewrite_title: { label: "重写标题", kind: "boolean", value: "false", hint: "按建议标题更新 Issue 标题（需人工确认）。" },
  issue_use_unified_sections: { label: "统一结果区块", kind: "boolean", value: "true", hint: "使用新的结果区块配置，覆盖旧的分组配置。" },
  issue_result_sections: { label: "Issue 结果区块", kind: "multicheck", value: "summary,probable_cause,troubleshooting,evidence,missing_information,suggested_labels", options: ["summary", "suggested_title", "probable_cause", "troubleshooting", "evidence", "missing_information", "suggested_labels", "proposed_changes", "suggested_actions", "suggested_assignee"], hint: "选择最终评论中保留的区块，summary 始终输出。" },
  issue_result_sections_bug: { label: "缺陷类结果区块", kind: "multicheck", value: "summary,probable_cause,troubleshooting,evidence", options: ["summary", "probable_cause", "troubleshooting", "evidence", "proposed_changes"], hint: "缺陷类 Issue 单独使用的区块组合。" },
  pr_check_run: { label: "PR Check Run 可视化", kind: "boolean", value: "true", hint: "在 PR 的 Checks 里展示审查进度与结论。" },
  pr_auto_review: { label: "PR 自动提交 Review", kind: "boolean", value: "true", hint: "审查完成后直接提交 GitHub Review。" },
  pr_auto_merge_enabled: { label: "检查通过后自动合并", kind: "boolean", value: false ? "true" : "false", hint: "仅当必需检查全部通过时合并。" },
  pr_auto_merge_method: { label: "自动合并方式", kind: "enum", value: "squash", options: ["merge", "squash", "rebase"], hint: "自动合并使用的合并策略。" },
  pr_auto_merge_required_checks: { label: "自动合并必需检查", kind: "string", value: "ci/build,ci/test", hint: "逗号分隔的必需检查名。" },
  scan_enabled: { label: "定时扫描", kind: "boolean", value: "true", hint: "按仓库间隔定时扫描新 Issue / PR。" },
  repo_rules_enabled: { label: "仓库规则默认开关", kind: "boolean", value: "true", hint: "控制仓库目录与外部链接规则。" },
  review_rules_global_tier: { label: "全局规则容量档位", kind: "enum", value: "standard", options: ["basic", "standard", "large"], hint: "档位越高可保存的全局规则越长。" },
  embedding_base_url: { label: "Embedding Base URL", kind: "string", value: "https://api.deepseek.com/v1", hint: "重复检测与相似 Issue 召回使用的嵌入服务。" },
  embedding_api_key: { label: "Embedding API Key", kind: "secret", secret: true, value: "sk-••••••••", hasValue: true, hint: "加密保存，不回显。" },
  embedding_model: { label: "Embedding 模型", kind: "string", value: "text-embedding-3-large", hint: "向量维度需与库内一致（3072）。" },
  agent_team_enabled: { label: "专家团队审查", kind: "boolean", value: "true", hint: "启用后由多位专家并行评审，再由主编合并。" },
  auto_fix_enabled: { label: "自动修复建议", kind: "boolean", value: "false", hint: "为低风险发现生成可应用的修复补丁。" },
  spam_handling: { label: "垃圾内容处理", kind: "enum", value: "label", options: ["off", "label", "close"], hint: "识别为垃圾的 Issue 处理方式。" },
  alert_webhook_url: { label: "告警 Webhook", kind: "string", value: "", hint: "任务失败 / 队列积压时推送的地址。" },
  alert_failed_tasks_threshold: { label: "失败任务阈值", kind: "number", value: "3", hint: "一小时失败任务超过该值触发告警。" },
  alert_queue_backlog_threshold: { label: "队列积压阈值", kind: "number", value: "20", hint: "排队任务超过该值触发告警。" },
  alert_stale_tasks_threshold: { label: "滞留任务阈值", kind: "number", value: "6", hint: "运行超时任务数超过该值触发告警。" },
  log_level: { label: "日志级别", kind: "enum", value: "info", options: ["debug", "info", "warn", "error"], hint: "调整后需重启服务生效。" },
  webui_api_token: { label: "WebUI 访问令牌", kind: "secret", secret: true, value: "••••••••", hasValue: true, hint: "旧版令牌登录入口；建议改用账号密码或 GitHub 登录。" },
  oauth_client_id: { label: "OAuth Client ID", kind: "string", value: "Iv1.preview0001", hint: "仅用于 WebUI 登录。" },
  oauth_client_secret: { label: "OAuth Client Secret", kind: "secret", secret: true, value: "••••••••", hasValue: true, hint: "加密保存，不回显。" },
  github_webhook_enabled: { label: "Webhook 事件入口", kind: "boolean", value: "true", hint: "关闭后新 Issue / PR 不会实时触发分析。" },
  github_webhook_secret: { label: "Webhook Secret", kind: "secret", secret: true, value: "••••••••", hasValue: true, hint: "用于校验 GitHub 投递签名。" },
};

function settingItem(key) {
  const meta = SETTING_META[key] ?? { label: key, kind: "string", value: "", hint: "" };
  return {
    key,
    group: "general",
    kind: meta.kind ?? "string",
    label: meta.label,
    hint: meta.hint ?? "",
    secret: Boolean(meta.secret),
    repoScoped: false,
    hotReload: "poll",
    ...(meta.options ? { options: meta.options } : {}),
    source: "database",
    value: String(meta.value),
    envConfigured: true,
    envVar: key.toUpperCase(),
    defaultValue: meta.kind === "boolean" ? "false" : "",
    hasValue: meta.hasValue ?? true,
    updatedAt: iso(120),
  };
}

const ISSUE_RESULT = {
  subjectType: "issue",
  subjectNumber: 199,
  repositoryFullName: "acme/prism-demo",
  revision: "rev-8a1f2c",
  published: true,
  createdAt: iso(35),
  result: {
    summary: "定时扫描在开启「跟踪 Issue」后，同一仓库的重复 Issue 会被反复入队，导致审查队列积压。",
    severity: "S2",
    priority: "P1",
    quality: "good",
    category: "bug",
    suggestedTitle: "fix(scan): 跟踪 Issue 去重失效导致任务重复入队",
    probableCause: "扫描任务按 updatedAt 去重，但跟踪 Issue 的正文在每次扫描后被 bot 更新，反而不断刷新 updatedAt。",
    confidence: { severity: 0.86, rootCause: 0.72, suggestion: 0.64 },
    evidence: [
      { kind: "log", excerpt: "scan.run repo=acme/prism-demo created=2 skipped=0 同一 Issue 连续两轮入队" },
      { kind: "code", excerpt: "apps/api/src/scan/pass.ts:118 使用 updatedAt 比较，未排除 bot 自身写入" },
    ],
    troubleshooting: [
      "在仓库扫描页连续两次点击「立即扫描」，观察是否重复创建任务",
      "检查 .apertureprism 跟踪 Issue 的更新时间是否每轮都被刷新",
    ],
    missingInformation: ["Node 与 pnpm 版本", "是否启用了「创建跟踪 Issue」选项"],
    suggestedLabels: ["bug", "scan", "severity:S2"],
    suggestedAssignee: "coldbreeze",
    proposedChanges: [
      { path: "apps/api/src/scan/pass.ts", locator: "L118", change: "去重时以 bot 写入前的 updatedAt 为准，或改用 fingerprint 比对" },
      { path: "apps/api/src/scan/tracking.ts", locator: "L64", change: "跟踪 Issue 正文更新改为静默写入，不刷新 updatedAt" },
    ],
    suggestedActions: ["补充扫描去重的回归测试", "为跟踪 Issue 增加 fingerprint 列"],
  },
};

const PR_RESULT = {
  subjectType: "pr",
  subjectNumber: 203,
  repositoryFullName: "acme/prism-demo",
  revision: "6fb4b2d",
  published: true,
  createdAt: iso(20),
  result: {
    summary: "内嵌 Node 启动时补上 LD_LIBRARY_PATH 与诊断信息，方向正确；需要注意 Windows 路径分隔与失败时的日志脱敏。",
    overallTone: "comment",
    changedFileCount: 6,
    additions: 184,
    deletions: 22,
    findings: [
      { rule: "correctness/path-join", severity: "medium", file: "apps/desktop/src/node-launch.ts", message: "拼接动态库目录时使用字符串拼接，Windows 下会混用分隔符。", evidence: "const dir = base + '/lib';", suggestion: "改用 path.join(base, 'lib') 并按平台取分隔符。", afterLine: 42 },
      { rule: "security/log-secret", severity: "high", file: "apps/desktop/src/diagnostics.ts", message: "诊断信息会输出环境变量快照，可能包含令牌。", evidence: "log(JSON.stringify(process.env));", suggestion: "输出前过滤 *TOKEN* / *SECRET* / *KEY* 字段。", afterLine: 118 },
      { rule: "style/no-unused-export", severity: "info", file: "apps/desktop/src/node-launch.ts", message: "export 的 resolveLibDir 仅在本文件使用。", evidence: "export function resolveLibDir(", suggestion: "去掉 export。", afterLine: 12 },
    ],
  },
};

const MEMORY_ITEMS = [
  { id: "mem-1", repositoryId: null, kind: "rule", title: "禁止直接修改数据库 schema", content: "schema 变更必须先生成正式 Drizzle migration 再提交，评审时优先检查迁移文件是否配套。", sourceType: "manual", sourceRef: null, consolidated: true, createdAt: iso(600), updatedAt: iso(600) },
  { id: "mem-2", repositoryId: "repo-1", kind: "knowledge", title: "桌面端构建依赖 pnpm workspace 协议", content: "apps/desktop 依赖 @apertureprism/shared 的 workspace:* 版本，单独 npm install 会失败。", sourceType: "manual", sourceRef: null, consolidated: true, createdAt: iso(1500), updatedAt: iso(1500) },
  { id: "mem-3", repositoryId: "repo-1", kind: "reflection", title: "#199 重复入队：去重键应包含 fingerprint", content: "本轮分析发现跟踪 Issue 的更新会刷新 updatedAt，导致按时间去重失效；后续遇到类似入队问题应先看去重键。", sourceType: "issue_analysis", sourceRef: "#199", consolidated: false, createdAt: iso(30), updatedAt: iso(30) },
  { id: "mem-4", repositoryId: "repo-2", kind: "reflection", title: "#181 审查漏掉 i18n 文案", content: "PR 审查对新增界面文案的语言一致性检查不足，应在规则里补一条 i18n 检查。", sourceType: "pr_review", sourceRef: "#181", consolidated: false, createdAt: iso(500), updatedAt: iso(500) },
  { id: "mem-5", repositoryId: null, kind: "reflection", title: "多平台构建验证很有价值", content: "Tauri 三平台构建能在合并前暴露动态库与签名问题，建议涉及 Rust 的 PR 都触发一次。", sourceType: "pr_review", sourceRef: "#203", consolidated: false, createdAt: iso(18), updatedAt: iso(18) },
];

const PROVIDER_OVERVIEW = {
  policies: [
    { role: "issue_analysis", version: 3, createdAt: iso(2000), candidates: [{ provider: "deepseek", model: "deepseek-chat", accountName: "deepseek-main" }, { provider: "newapi", model: "gpt-4o-mini", accountName: "newapi-backup" }] },
    { role: "pr_review", version: 4, createdAt: iso(1800), candidates: [{ provider: "deepseek", model: "deepseek-reasoner", accountName: "deepseek-main" }] },
    { role: "expert_review", version: 1, createdAt: iso(900), candidates: [{ provider: "newapi", model: "gpt-4o", accountName: "newapi-main" }] },
    { role: "memory_consolidation", version: 2, createdAt: iso(3000), candidates: [{ provider: "deepseek", model: "deepseek-chat", accountName: "deepseek-main" }] },
  ],
  accounts: [
    { provider: "deepseek", name: "deepseek-main", baseUrl: "https://api.deepseek.com/v1", available: true },
    { provider: "newapi", name: "newapi-main", baseUrl: "https://newapi.example.com/v1", available: true },
  ],
};

const USERS = [
  { login: "preview-admin", displayName: "预览管理员", isAdmin: true, isReadOnly: false },
  { login: "coldbreeze", displayName: "寒拂晴", isAdmin: true, isReadOnly: false },
  { login: "mjy1113451", displayName: "You have no egg", isAdmin: false, isReadOnly: false },
  { login: "reviewer-bot", displayName: "只读审核员", isAdmin: false, isReadOnly: true },
];

const LABEL_RULES = {
  prefixes: ["category", "severity", "priority"],
  items: [
    { key: "category:bug", label: "bug", enabled: true },
    { key: "category:enhancement", label: "enhancement", enabled: true },
    { key: "severity:S1", label: "critical", enabled: true },
    { key: "severity:S2", label: "severity:S2", enabled: false },
    { key: "priority:P1", label: "priority:P1", enabled: true },
  ],
};

const GRANTS = {
  items: [
    { userLogin: "coldbreeze", repositoryId: "repo-1", access: "manage" },
    { userLogin: "coldbreeze", repositoryId: "repo-2", access: "view" },
    { userLogin: "mjy1113451", repositoryId: "repo-1", access: "view" },
    { userLogin: "reviewer-bot", repositoryId: "repo-3", access: "view" },
  ],
};

const VECTOR_STATS = {
  documents: 1842,
  withEmbedding: 1793,
  withSignals: 1654,
  repositoryCoverage: 3,
  embeddingModel: "text-embedding-3-large",
  embeddingConfigured: true,
  lastIndexedAt: iso(24),
};

const INDEX_STATUS = {
  lastPass: { pass: 42, rebuild: false, startedAt: iso(26), finishedAt: iso(24), durationMs: 96_400, repos: 3, indexed: 48, skippedUnchanged: 1794, embedded: 31, errors: [] },
  pendingTrigger: false,
  pendingRebuild: false,
};

const LOGS = {
  events: [
    { taskId: "task-203-pr", eventType: "task.publishing", data: { channel: "github_pull_request_review" }, createdAt: iso(2) },
    { taskId: "task-203-pr", eventType: "task.analysis_usage", data: { model: "deepseek-reasoner", inputTokens: 21450, outputTokens: 1680 }, createdAt: iso(9) },
    { taskId: "task-199-issue", eventType: "task.publishing", data: { channel: "issue_comment" }, createdAt: iso(3) },
    { taskId: "task-192-issue", eventType: "task.retry_scheduled", data: { category: "provider_timeout", attempt: 3 }, createdAt: iso(63) },
    { taskId: "task-188-issue", eventType: "task.canceled", data: { by: "coldbreeze" }, createdAt: iso(180) },
    { taskId: "task-idx", eventType: "task.leased", data: { workerId: "worker-01" }, createdAt: iso(4) },
  ],
  deliveries: [
    { eventName: "pull_request.opened", status: "ok", outcomeReason: null, receivedAt: iso(20) },
    { eventName: "issues.opened", status: "ok", outcomeReason: null, receivedAt: iso(34) },
    { eventName: "pull_request.synchronize", status: "ignored", outcomeReason: "duplicate_delivery", receivedAt: iso(58) },
    { eventName: "issue_comment.created", status: "ok", outcomeReason: null, receivedAt: iso(96) },
  ],
};

const METRICS = {
  counters: { "tasks.created": 128, "tasks.completed": 112, "tasks.failed": 9, "webhook.received": 342, "api.requests": 5821 },
  durations: {
    "task.analysis": { count: 112, totalMs: 7_842_000 },
    "task.review": { count: 64, totalMs: 5_120_400 },
    "api.request": { count: 5821, totalMs: 486_200 },
  },
  gauges: { "queue.depth": 3, "tasks.running": 2, "db.pool.active": 4, "sse.clients": 1 },
  since: iso(60 * 26),
};

const ALERTS = {
  items: [
    { id: "alert-1", severity: "warning", message: "队列积压 3 条，超过阈值 20 的 15%", status: "resolved", firstAt: iso(180), lastAt: iso(120), value: 3 },
    { id: "alert-2", severity: "critical", message: "GitHub API 触发限流，重试等待中", status: "active", firstAt: iso(20), lastAt: iso(4), value: 1 },
  ],
};

const CAPABILITIES = {
  enabled: true,
  skills: [
    { id: "skill-security", name: "安全审查", appliesTo: "pr", description: "检查注入、鉴权、密钥泄露等风险" },
    { id: "skill-perf", name: "性能审查", appliesTo: "pr", description: "识别 N+1、重复计算与阻塞调用" },
    { id: "skill-i18n", name: "文案一致性", appliesTo: "pr", description: "检查界面文案语言与术语一致" },
    { id: "skill-repro", name: "复现路径", appliesTo: "issue", description: "从描述中补齐可复现步骤" },
  ],
  experts: [
    { id: "expert-backend", name: "后端专家", appliesTo: "pr" },
    { id: "expert-frontend", name: "前端专家", appliesTo: "pr" },
    { id: "expert-triage", name: "分诊专家", appliesTo: "issue" },
  ],
};

const AUDIT = {
  items: [
    { id: "aud-1", actor: "coldbreeze", action: "settings.update", target: "pr_auto_merge_enabled", detail: { from: "true", to: "false" }, ip: "203.0.113.24", createdAt: iso(12) },
    { id: "aud-2", actor: "coldbreeze", action: "provider.save", target: "deepseek/deepseek-main", detail: { model: "deepseek-chat" }, ip: "203.0.113.24", createdAt: iso(70) },
    { id: "aud-3", actor: "preview-admin", action: "results.revoke", target: "acme/prism-demo#203", detail: { comments: 2, reviews: 1, labels: 1 }, ip: "198.51.100.7", createdAt: iso(240) },
    { id: "aud-4", actor: "preview-admin", action: "auth.login", target: null, detail: { method: "oauth" }, ip: "198.51.100.7", createdAt: iso(320) },
  ],
};

const REPO_RULES = {
  githubConfigured: true,
  items: REPOS.map((fullName, i) => {
    const [owner, name] = fullName.split("/");
    return {
      id: `repo-${i + 1}`,
      owner,
      name,
      fullName,
      enabled: i !== 2,
      hasRulesDir: i !== 2,
      files: i === 0 ? [{ name: "hard-rules.md", path: ".apertureprism/rules/hard-rules.md" }, { name: "style.md", path: ".apertureprism/rules/style.md" }] : i === 1 ? [{ name: "security.md", path: ".apertureprism/rules/security.md" }] : [],
    };
  }),
};

const GLOBAL_RULES = {
  content: "# 全局审核规则\n\n- 禁止在日志中输出访问令牌与私钥\n- 数据库 schema 变更必须配套迁移文件\n- 中文界面文案统一使用「配置」而非「设定」\n- 涉及 Rust 的改动需通过三平台构建\n",
  contentHash: "sha256:9f2c7a41",
  updatedAt: iso(3200),
  canManage: true,
  maxChars: 20000,
  maxBytes: 40000,
};

const RUNTIME_CONFIG = {
  host: "127.0.0.1",
  port: 8080,
  logLevel: "info",
  githubWebhookConfigured: true,
  githubAppConfigured: true,
  githubAppSlug: "apertureprism-preview",
  webuiAuthEnabled: true,
  modelProviders: ["deepseek", "newapi"],
  embeddingModel: "text-embedding-3-large",
  embeddingConfigured: true,
  qqBotProtocols: ["onebot11"],
  qqOfficialConfigured: true,
  oauthConfigured: true,
  oauthEnabled: true,
  apiRateLimit: 120,
  webhookRateLimit: 300,
};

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


        /* ---------- 预览页面示例数据 ---------- */
        if (path === "/config") return sendJson(res, 200, RUNTIME_CONFIG);
        if (path === "/settings/bootstrap") {
          return sendJson(res, 200, {
            healthy: true,
            items: [
              { key: "github_app_id", configured: true, required: true, label: "GitHub App ID", hint: "GitHub App 的 App ID。" },
              { key: "github_app_private_key", configured: true, required: true, label: "GitHub App 私钥", hint: "用于签发安装令牌。" },
              { key: "webhook_secret", configured: true, required: true, label: "Webhook Secret", hint: "校验 GitHub 回调签名。" },
              { key: "deepseek_api_key", configured: true, required: false, label: "DeepSeek API Key", hint: "deepseek 模型的凭据。" },
            ],
          });
        }
        if (path === "/bot/status") return sendJson(res, 200, { status: "exited", ok: true });
        if (path === "/settings") {
          return sendJson(res, 200, { items: Object.keys(SETTING_META).map(settingItem) });
        }
        if (path === "/results") {
          const type = url.searchParams.get("type") ?? "issue";
          return sendJson(res, 200, { items: type === "pr" ? [PR_RESULT] : [ISSUE_RESULT] });
        }
        if (path === "/memory" && method === "GET") {
          return sendJson(res, 200, {
            items: MEMORY_ITEMS,
            counts: { reflection: 3, rule: 1, knowledge: 1 },
          });
        }
        if (path === "/providers") return sendJson(res, 200, PROVIDER_OVERVIEW);
        if (path === "/users") return sendJson(res, 200, { items: USERS });
        if (path === "/label-rules") return sendJson(res, 200, LABEL_RULES);
        if (path === "/grants") return sendJson(res, 200, GRANTS);
        if (path === "/vector") return sendJson(res, 200, VECTOR_STATS);
        if (path === "/index/status") return sendJson(res, 200, INDEX_STATUS);
        if (path === "/logs") return sendJson(res, 200, LOGS);
        if (path === "/metrics") return sendJson(res, 200, METRICS);
        if (path === "/alerts") return sendJson(res, 200, ALERTS);
        if (path === "/capabilities") return sendJson(res, 200, CAPABILITIES);
        if (path === "/audit") return sendJson(res, 200, AUDIT);
        if (path === "/repo-rules/global") return sendJson(res, 200, GLOBAL_RULES);
        if (path === "/repo-rules") return sendJson(res, 200, REPO_RULES);
        if (/^\/repo-rules\/[^/]+$/.test(path)) {
          const id = decodeURIComponent(path.slice("/repo-rules/".length));
          const found = REPO_RULES.items.find((item) => item.id === id) ?? REPO_RULES.items[0];
          return sendJson(res, 200, { ...found, ref: "main" });
        }
        if (path === "/webhook-selftest") {
          return sendJson(res, 200, {
            webhookUrl: "https://review.example.com/github/webhook",
            urlLooksRight: true,
            recentDeliveries: [
              { event: "pull_request", statusCode: 200, deliveredAt: iso(20) },
              { event: "issues", statusCode: 200, deliveredAt: iso(34) },
            ],
            diagnosis: "链路正常：最近 2 次投递均返回 200，签名校验通过。",
          });
        }

        if (path === "/api/workbench/summary") {
          return sendJson(res, 200, WORKBENCH_SUMMARY);
        }
        if (path === "/api/workbench/trends") {
          const days = Number(url.searchParams.get("days") ?? 30);
          return sendJson(res, 200, buildTrends(days));
        }
        // 工作台其余端点：列表类返回空集合、门禁返回一次通过与警告混合的结论，
        // 让预览能走通 13 个 tab 的空态，而不是整页 404。
        if (path.startsWith("/api/workbench/")) {
          const rest = path.slice("/api/workbench/".length);
          const seg = rest.split("/")[0];
          const repository = url.searchParams.get("repository") ?? "acme/prism-demo";
          const COLLECTIONS = [
            "policies",
            "baselines",
            "findings",
            "suppressions",
            "batches",
            "feedback",
            "budgets",
            "evaluations",
            "audit",
          ];
          if (COLLECTIONS.includes(seg)) {
            return sendJson(res, 200, { items: [], total: 0 });
          }
          if (seg === "gate") {
            return sendJson(res, 200, {
              repository,
              decision: "warn",
              policyId: null,
              policyVersion: null,
              baselineId: null,
              checks: [
                { name: "新增高风险发现", decision: "pass", message: "没有新增未处置的高风险发现", findingIds: [] },
                { name: "基线偏离", decision: "warn", message: "2 个发现不在当前基线内，建议人工确认", findingIds: [] },
              ],
              counts: { total: 6, new: 2, existing: 3, suppressed: 1, resolved: 0 },
              evaluatedAt: iso(5),
            });
          }
          if (seg === "reports") {
            return sendJson(res, 200, { format: "markdown", content: "# 审查报告（预览）\n\n当前仓库 6 个发现，2 个新增。\n" });
          }
          return sendJson(res, 200, {});
        }

        next();
      });
    },
  };
}