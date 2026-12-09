import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// 时间戳统一以毫秒整数存储，ID 由应用层生成。
const timestamp = (name: string) => integer(name, { mode: "timestamp_ms" });

export const repositories = sqliteTable(
  "repositories",
  {
    id: text("id").primaryKey(),
    githubId: text("github_id").notNull(),
    owner: text("owner").notNull(),
    name: text("name").notNull(),
    installationId: text("installation_id"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [uniqueIndex("repositories_github_id_unique").on(table.githubId)],
);

export const githubInstallations = sqliteTable(
  "github_installations",
  {
    id: text("id").primaryKey(),
    githubInstallationId: text("github_installation_id").notNull(),
    accountLogin: text("account_login").notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("github_installations_external_id_unique").on(
      table.githubInstallationId,
    ),
  ],
);

export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id").notNull(),
    eventName: text("event_name").notNull(),
    payload: text("payload", { mode: "json" }).$type<unknown>().notNull(),
    receivedAt: timestamp("received_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    processedAt: timestamp("processed_at"),
    processingStatus: text("processing_status").default("received").notNull(),
    taskId: text("task_id"),
    outcomeReason: text("outcome_reason"),
  },
  (table) => [
    uniqueIndex("webhook_deliveries_delivery_id_unique").on(table.deliveryId),
  ],
);

export const analysisTasks = sqliteTable(
  "analysis_tasks",
  {
    id: text("id").primaryKey(),
    taskType: text("task_type").notNull(),
    repositoryId: text("repository_id").references(() => repositories.id),
    subjectNumber: integer("subject_number"),
    subjectRevision: text("subject_revision").notNull(),
    policyVersion: text("policy_version").notNull(),
    dedupeKey: text("dedupe_key").notNull(),
    status: text("status")
      .$type<
        | "queued"
        | "leased"
        | "running"
        | "publishing"
        | "completed"
        | "retry_wait"
        | "failed"
        | "canceled"
      >()
      .default("queued")
      .notNull(),
    priority: integer("priority").default(0).notNull(),
    payload: text("payload", { mode: "json" }).$type<unknown>().notNull(),
    pendingPayload: text("pending_payload", { mode: "json" }).$type<unknown>(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at"),
    heartbeatAt: timestamp("heartbeat_at"),
    attemptCount: integer("attempt_count").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(3).notNull(),
    nextAttemptAt: timestamp("next_attempt_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    lastErrorCategory: text("last_error_category"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("analysis_tasks_dedupe_key_unique").on(table.dedupeKey),
    index("analysis_tasks_claim_idx").on(
      table.status,
      table.nextAttemptAt,
      table.priority,
    ),
    index("analysis_tasks_lease_expiry_idx").on(table.leaseExpiresAt),
  ],
);

export const taskAttempts = sqliteTable(
  "task_attempts",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analysisTasks.id),
    attemptNumber: integer("attempt_number").notNull(),
    workerId: text("worker_id").notNull(),
    startedAt: timestamp("started_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    finishedAt: timestamp("finished_at"),
    errorCategory: text("error_category"),
  },
  (table) => [
    uniqueIndex("task_attempts_task_number_unique").on(
      table.taskId,
      table.attemptNumber,
    ),
  ],
);

export const taskEvents = sqliteTable(
  "task_events",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analysisTasks.id),
    eventType: text("event_type").notNull(),
    data: text("data", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    index("task_events_task_created_idx").on(table.taskId, table.createdAt),
  ],
);

export const outboxEvents = sqliteTable(
  "outbox_events",
  {
    id: text("id").primaryKey(),
    topic: text("topic").notNull(),
    aggregateId: text("aggregate_id").notNull(),
    payload: text("payload", { mode: "json" }).$type<unknown>().notNull(),
    availableAt: timestamp("available_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    publishedAt: timestamp("published_at"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    index("outbox_events_publish_idx").on(table.publishedAt, table.availableAt),
  ],
);

export const providerAccounts = sqliteTable(
  "provider_accounts",
  {
    id: text("id").primaryKey(),
    provider: text("provider").notNull(),
    name: text("name").notNull(),
    encryptedCredential: text("encrypted_credential").notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("provider_accounts_provider_name_unique").on(
      table.provider,
      table.name,
    ),
  ],
);

export const modelRolePolicies = sqliteTable(
  "model_role_policies",
  {
    id: text("id").primaryKey(),
    role: text("role").notNull(),
    version: text("version").notNull(),
    candidates: text("candidates", { mode: "json" }).$type<unknown>().notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("model_role_policies_role_version_unique").on(
      table.role,
      table.version,
    ),
  ],
);

export const externalPublications = sqliteTable(
  "external_publications",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analysisTasks.id),
    idempotencyKey: text("idempotency_key").notNull(),
    externalObjectId: text("external_object_id"),
    channel: text("channel").notNull(),
    checkRunCompletedAt: timestamp("check_run_completed_at"),
    issueCommentPendingAttemptId: text("issue_comment_pending_attempt_id"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("external_publications_idempotency_unique").on(
      table.idempotencyKey,
    ),
    index("external_publications_pending_check_idx")
      .on(table.updatedAt, table.id)
      .where(
        sql`${table.channel} = 'check_run' and ${table.checkRunCompletedAt} is null`,
      ),
    index("external_publications_pending_issue_comment_idx")
      .on(table.updatedAt, table.id)
      .where(
        sql`${table.channel} = 'github_issue_comment' and ${table.issueCommentPendingAttemptId} is not null`,
      ),
  ],
);

// SQLite 不建向量索引；本地 index worker 在配置 EMBEDDING_* 时把向量 JSON
// 写入 embedding 列，供后续重复检测扩展，未配置时保持为空。
export const issueDocuments = sqliteTable(
  "issue_documents",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id").references(() => repositories.id),
    issueNumber: integer("issue_number").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    versions: text("versions", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    errorCodes: text("error_codes", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    paths: text("paths", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    languages: text("languages", { mode: "json" })
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'`),
    hasStackTrace: integer("has_stack_trace", { mode: "boolean" })
      .default(false)
      .notNull(),
    hasReproduction: integer("has_reproduction", { mode: "boolean" })
      .default(false)
      .notNull(),
    contentHash: text("content_hash"),
    /** 配置了 EMBEDDING_* 时写入的向量（JSON 数组）；未配置时为空。 */
    embedding: text("embedding"),
    indexedAt: timestamp("indexed_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("issue_documents_repo_issue_unique").on(
      table.repositoryId,
      table.issueNumber,
    ),
  ],
);

export const subjectResults = sqliteTable(
  "subject_results",
  {
    id: text("id").primaryKey(),
    subjectType: text("subject_type").notNull(),
    subjectNumber: integer("subject_number").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    revision: text("revision").notNull(),
    taskId: text("task_id").references(() => analysisTasks.id),
    result: text("result", { mode: "json" }).$type<unknown>().notNull(),
    published: integer("published", { mode: "boolean" })
      .default(false)
      .notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("subject_results_task_unique").on(table.taskId),
    index("subject_results_type_number_idx").on(
      table.subjectType,
      table.subjectNumber,
      table.createdAt,
    ),
  ],
);

export const pullRequestAutoMerges = sqliteTable(
  "pull_request_auto_merges",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analysisTasks.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    installationId: text("installation_id").notNull(),
    repositoryFullName: text("repository_full_name").notNull(),
    pullNumber: integer("pull_number").notNull(),
    headSha: text("head_sha").notNull(),
    method: text("method")
      .$type<"merge" | "squash" | "rebase">()
      .default("squash")
      .notNull(),
    status: text("status")
      .$type<"pending" | "waiting" | "blocked" | "merged" | "canceled">()
      .default("pending")
      .notNull(),
    reason: text("reason").default("awaiting_checks").notNull(),
    message: text("message"),
    mergeCommitSha: text("merge_commit_sha"),
    attempts: integer("attempts").default(0).notNull(),
    nextAttemptAt: timestamp("next_attempt_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    completedAt: timestamp("completed_at"),
  },
  (table) => [
    uniqueIndex("pull_request_auto_merges_task_unique").on(table.taskId),
    index("pull_request_auto_merges_pending_idx")
      .on(table.nextAttemptAt, table.id)
      .where(sql`${table.status} in ('pending', 'waiting', 'blocked')`),
    index("pull_request_auto_merges_repository_idx").on(
      table.repositoryId,
      table.createdAt,
    ),
    check(
      "pull_request_auto_merges_pull_positive",
      sql`${table.pullNumber} > 0`,
    ),
    check(
      "pull_request_auto_merges_attempts_nonnegative",
      sql`${table.attempts} >= 0`,
    ),
    check(
      "pull_request_auto_merges_method_valid",
      sql`${table.method} in ('merge', 'squash', 'rebase')`,
    ),
    check(
      "pull_request_auto_merges_status_valid",
      sql`${table.status} in ('pending', 'waiting', 'blocked', 'merged', 'canceled')`,
    ),
  ],
);

export const systemSettings = sqliteTable(
  "system_settings",
  {
    key: text("key").primaryKey(),
    value: text("value").notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [index("system_settings_key_idx").on(table.key)],
);

export const labelRules = sqliteTable(
  "label_rules",
  {
    id: text("id").primaryKey(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [uniqueIndex("label_rules_key_unique").on(table.key)],
);

export const users = sqliteTable(
  "users",
  {
    id: text("id").primaryKey(),
    login: text("login").notNull(),
    displayName: text("display_name").default("").notNull(),
    isAdmin: integer("is_admin", { mode: "boolean" }).default(false).notNull(),
    isReadOnly: integer("is_read_only", { mode: "boolean" })
      .default(false)
      .notNull(),
    passwordHash: text("password_hash"),
    totpSecret: text("totp_secret"),
    totpEnabled: integer("totp_enabled", { mode: "boolean" })
      .default(false)
      .notNull(),
    lastLoginAt: timestamp("last_login_at"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [uniqueIndex("users_login_unique").on(table.login)],
);

export const userSessions = sqliteTable(
  "user_sessions",
  {
    id: text("id").primaryKey(),
    userLogin: text("user_login")
      .notNull()
      .references(() => users.login, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    authMethod: text("auth_method").notNull(),
    issuedAt: timestamp("issued_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    expiresAt: timestamp("expires_at").notNull(),
    lastSeenAt: timestamp("last_seen_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    revokedAt: timestamp("revoked_at"),
    userAgent: text("user_agent"),
    ip: text("ip"),
  },
  (table) => [
    uniqueIndex("user_sessions_token_hash_unique").on(table.tokenHash),
    index("user_sessions_user_revoked_idx").on(
      table.userLogin,
      table.revokedAt,
    ),
  ],
);

export const repositoryGrants = sqliteTable(
  "repository_grants",
  {
    userLogin: text("user_login")
      .notNull()
      .references(() => users.login, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    access: text("access").default("view").notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userLogin, table.repositoryId] }),
    index("repository_grants_repo_idx").on(table.repositoryId),
  ],
);

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    id: text("id").primaryKey(),
    actor: text("actor").default("").notNull(),
    action: text("action").notNull(),
    target: text("target"),
    detail: text("detail", { mode: "json" })
      .$type<unknown>()
      .default(sql`'{}'`)
      .notNull(),
    ip: text("ip"),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [index("audit_logs_created_idx").on(table.createdAt)],
);

export const repoMemory = sqliteTable(
  "repo_memory",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id").references(() => repositories.id),
    kind: text("kind").notNull(),
    title: text("title").notNull(),
    content: text("content").notNull(),
    sourceType: text("source_type"),
    sourceRef: text("source_ref"),
    consolidated: integer("consolidated", { mode: "boolean" })
      .default(false)
      .notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    index("repo_memory_repo_kind_idx").on(table.repositoryId, table.kind),
    index("repo_memory_consolidated_idx").on(table.consolidated),
  ],
);

export const scanConfigs = sqliteTable("scan_configs", {
  repositoryId: text("repository_id")
    .primaryKey()
    .references(() => repositories.id),
  enabled: integer("enabled", { mode: "boolean" }).default(true).notNull(),
  intervalMinutes: integer("interval_minutes").default(1440).notNull(),
  maxIssues: integer("max_issues").default(50).notNull(),
  maxPrs: integer("max_prs").default(20).notNull(),
  autoAnalyzeIssues: integer("auto_analyze_issues", { mode: "boolean" })
    .default(true)
    .notNull(),
  autoAnalyzePrs: integer("auto_analyze_prs", { mode: "boolean" })
    .default(true)
    .notNull(),
  createTrackingIssues: integer("create_tracking_issues", { mode: "boolean" })
    .default(false)
    .notNull(),
  updatedAt: timestamp("updated_at")
    .default(sql`(unixepoch() * 1000)`)
    .notNull(),
});

export const scanRuns = sqliteTable(
  "scan_runs",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id").references(() => repositories.id),
    startedAt: timestamp("started_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
    finishedAt: timestamp("finished_at"),
    status: text("status").default("running").notNull(),
    trigger: text("trigger").default("scheduled").notNull(),
    scannedIssues: integer("scanned_issues").default(0).notNull(),
    scannedPrs: integer("scanned_prs").default(0).notNull(),
    createdIssueTasks: integer("created_issue_tasks").default(0).notNull(),
    createdPrTasks: integer("created_pr_tasks").default(0).notNull(),
    createdTrackingIssues: integer("created_tracking_issues")
      .default(0)
      .notNull(),
    skipped: integer("skipped").default(0).notNull(),
    error: text("error"),
  },
  (table) => [
    index("scan_runs_repo_started_idx").on(table.repositoryId, table.startedAt),
  ],
);

export const scanTracking = sqliteTable(
  "scan_tracking",
  {
    id: text("id").primaryKey(),
    repositoryId: text("repository_id").references(() => repositories.id),
    subjectType: text("subject_type").notNull(),
    subjectNumber: integer("subject_number").notNull(),
    trackingIssueNumber: integer("tracking_issue_number").notNull(),
    createdAt: timestamp("created_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    uniqueIndex("scan_tracking_repo_subject_unique").on(
      table.repositoryId,
      table.subjectType,
      table.subjectNumber,
    ),
  ],
);

export const repositorySettings = sqliteTable(
  "repository_settings",
  {
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    value: text("value").notNull(),
    updatedAt: timestamp("updated_at")
      .default(sql`(unixepoch() * 1000)`)
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.repositoryId, table.key] }),
    index("repository_settings_repo_idx").on(table.repositoryId),
  ],
);
