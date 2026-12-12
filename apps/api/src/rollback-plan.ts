/**
 * 回滚决策（纯逻辑）。
 *
 * 这是 `scripts/lib/rollback-plan.mjs` 的 TypeScript 镜像：shell 侧（update.sh）需要
 * 直接调用 .mjs，api 侧在编译产物里无法引用仓库根目录的 scripts/，因此两处实现保持
 * 同一套规则与 reason 字符串，并由 `rollback.test.ts` 的对照用例保证行为一致。
 *
 * 规则：
 * - compatible：只切旧镜像、不动数据库；仅当「已应用迁移 ⊆ 目标镜像声明迁移」时允许。
 * - restore：破坏性兜底（停写 → psql 恢复 → 切旧镜像），必须显式确认且必须有备份。
 */
import type { SchemaMigration } from "./schema-manifest.js";

export const COMPATIBLE_MODE = "compatible";
export const RESTORE_MODE = "restore";
export type RollbackMode = typeof COMPATIBLE_MODE | typeof RESTORE_MODE;

export const ROLLBACK_REASONS = {
  compatible: "schema_compatible",
  incompatible: "schema_incompatible",
  targetUnknown: "target_schema_unknown",
  targetMissing: "target_missing",
  invalidMode: "invalid_mode",
  restore: "backup_restore",
  backupMissing: "backup_missing",
} as const;

export const KEEP_DATA_NOTICE = "数据库保留：更新后写入的新数据不会丢失";
export const DATA_LOSS_NOTICE =
  "恢复备份会覆盖当前数据库：备份之后新增或修改的数据都会丢失";

export interface RollbackStep {
  action: string;
  description: string;
  command?: string;
}

export interface RollbackPlan {
  mode: string;
  allowed: boolean;
  reason: string;
  steps: RollbackStep[];
  dataLoss: boolean;
  warnings: string[];
  targetTag: string | null;
  backupFile: string | null;
  blockingMigrations: string[];
  currentMigrations: string[];
  targetMigrations: string[] | null;
}

export type RollbackMigrationInput = ReadonlyArray<SchemaMigration | string> | null | undefined;

interface NormalizedMigration {
  key: string;
  label: string;
}

function migrationKey(migration: SchemaMigration | string): string | null {
  if (typeof migration === "string") return migration ? `tag:${migration}` : null;
  if (!migration || typeof migration !== "object") return null;
  if (typeof migration.when === "number" && Number.isFinite(migration.when)) {
    return `when:${migration.when}`;
  }
  return typeof migration.tag === "string" && migration.tag ? `tag:${migration.tag}` : null;
}

function normalize(
  migrations: RollbackMigrationInput,
): NormalizedMigration[] | null {
  if (!Array.isArray(migrations)) return null;
  const seen = new Set<string>();
  const items: NormalizedMigration[] = [];
  for (const migration of migrations) {
    const key = migrationKey(migration);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      label: typeof migration === "string" ? migration : migration.tag,
    });
  }
  return items;
}

function pinTagStep(targetTag: string): RollbackStep {
  return {
    action: "pin-tag",
    description: `把 IMAGE_TAG 固定为 ${targetTag}`,
    command: `sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=${targetTag}/" docker/.env.production`,
  };
}

const RECREATE_STEP: RollbackStep = {
  action: "recreate",
  description: "重建 web/worker 等服务容器（api 最后重启）",
  command: "docker compose up -d --force-recreate --no-deps <services>",
};

const HEALTH_STEP: RollbackStep = {
  action: "health",
  description: "API 重启后轮询 /health/ready，直到返回 200",
  command: "curl -fsS http://127.0.0.1:30001/health/ready",
};

export function buildRollbackPlan(
  input: {
    mode?: string;
    targetTag?: string | null;
    currentMigrations?: RollbackMigrationInput;
    targetMigrations?: RollbackMigrationInput;
    backupFile?: string | null;
  } = {},
): RollbackPlan {
  const mode = input.mode ?? COMPATIBLE_MODE;
  const current = normalize(input.currentMigrations) ?? [];
  const target = normalize(input.targetMigrations);
  const targetTag = typeof input.targetTag === "string" && input.targetTag ? input.targetTag : null;
  const backupFile =
    typeof input.backupFile === "string" && input.backupFile ? input.backupFile : null;
  const base = {
    mode,
    targetTag,
    backupFile,
    blockingMigrations: [] as string[],
    currentMigrations: current.map((item) => item.label),
    targetMigrations: target === null ? null : target.map((item) => item.label),
  };

  if (mode === RESTORE_MODE) {
    if (!backupFile) {
      return {
        ...base,
        allowed: false,
        reason: ROLLBACK_REASONS.backupMissing,
        steps: [],
        dataLoss: false,
        warnings: ["没有可用的备份文件：先用「更新（含备份）」生成备份，或手动执行 scripts/backup.mjs"],
      };
    }
    return {
      ...base,
      allowed: true,
      reason: ROLLBACK_REASONS.restore,
      dataLoss: true,
      warnings: [DATA_LOSS_NOTICE],
      steps: [
        {
          action: "restore-database",
          description: `由独立 updater 停止 API 与 worker 后，用 ${backupFile} 覆盖当前数据库（psql -v ON_ERROR_STOP=1）`,
          command: `docker run --rm --detach --entrypoint /bin/sh <api-image> -c 'docker compose stop api analysis-worker index-worker scheduler scan-worker && docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -f ${backupFile}'`,
        },
        ...(targetTag ? [pinTagStep(targetTag)] : []),
        RECREATE_STEP,
        HEALTH_STEP,
      ],
    };
  }

  if (mode !== COMPATIBLE_MODE) {
    return {
      ...base,
      allowed: false,
      reason: ROLLBACK_REASONS.invalidMode,
      steps: [],
      dataLoss: false,
      warnings: [`不支持的回滚模式：${mode}（仅 compatible / restore）`],
    };
  }

  if (!targetTag) {
    return {
      ...base,
      allowed: false,
      reason: ROLLBACK_REASONS.targetMissing,
      steps: [],
      dataLoss: false,
      warnings: ["没有指定回滚目标版本"],
    };
  }

  if (target === null) {
    return {
      ...base,
      allowed: false,
      reason: ROLLBACK_REASONS.targetUnknown,
      steps: [],
      dataLoss: false,
      warnings: [
        `无法读取 ${targetTag} 镜像声明的迁移集合（镜像过旧或缺少 schema-manifest.json）：不能确认旧镜像认识当前 schema，请人工确认后使用「恢复备份」`,
      ],
    };
  }

  const targetKeys = new Set(target.map((item) => item.key));
  const blocking = current
    .filter((item) => !targetKeys.has(item.key))
    .map((item) => item.label);
  if (blocking.length > 0) {
    return {
      ...base,
      allowed: false,
      reason: ROLLBACK_REASONS.incompatible,
      blockingMigrations: blocking,
      steps: [],
      dataLoss: false,
      warnings: [
        `当前数据库已应用 ${blocking.join(", ")}，${targetTag} 镜像未声明这些迁移：兼容回滚会得到 schema 不匹配的旧进程`,
        "如需回滚，只能使用「恢复备份」（显式确认，会丢失备份后的新数据）",
      ],
    };
  }

  return {
    ...base,
    allowed: true,
    reason: ROLLBACK_REASONS.compatible,
    dataLoss: false,
    warnings: [KEEP_DATA_NOTICE],
    steps: [
      pinTagStep(targetTag),
      RECREATE_STEP,
      HEALTH_STEP,
      {
        action: "keep-database",
        description: "不执行任何 SQL 恢复：数据库与新数据保持不变",
      },
    ],
  };
}

export function isRollbackMode(value: unknown): value is RollbackMode {
  return value === COMPATIBLE_MODE || value === RESTORE_MODE;
}
