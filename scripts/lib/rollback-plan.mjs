/**
 * 回滚决策（纯逻辑，无 IO）。
 *
 * 两种回滚语义：
 *   compatible —— 只把镜像切回旧版本，数据库保持不动（更新后产生的新数据不丢）。
 *                 当前库里「目标镜像不认识」的迁移必须全部是 additive（只新增表 / 可空列 / 索引，
 *                 旧代码照常读写）才允许；只要有一个 breaking（或性质未知）就拒绝。
 *   restore    —— 破坏性兜底：停写、用备份覆盖数据库、再切旧镜像。备份之后的新数据会丢失。
 *
 * 输入里的迁移用 `{ tag, when }` 描述（when 来自 drizzle journal，是跨版本稳定的身份），
 * 也接受纯 tag 字符串。`targetMigrations` 为 null/undefined 表示「目标镜像没有声明迁移」，
 * 此时一律拒绝兼容回滚，交由人工决策。
 *
 * CLI（update.sh 用）：node scripts/lib/rollback-plan.mjs < plan.json > result.json
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const COMPATIBLE_MODE = "compatible";
export const RESTORE_MODE = "restore";

export const COMPATIBLE_REASONS = {
  allowed: "schema_compatible",
  incompatible: "schema_incompatible",
  targetUnknown: "target_schema_unknown",
  targetTooOld: "target_too_old",
  targetMissing: "target_missing",
  invalidMode: "invalid_mode",
};

export const RESTORE_REASONS = {
  allowed: "backup_restore",
  missing: "backup_missing",
};

export const KEEP_DATA_NOTICE = "数据库保留：更新后写入的新数据不会丢失";
export const DATA_LOSS_NOTICE =
  "恢复备份会覆盖当前数据库：备份之后新增或修改的数据都会丢失";

/**
 * 第一个带迁移性质声明（manifest 里有 compatibility 字段）的版本。更早的镜像（包括已有
 * manifest 但没有该字段的 beta.12）判定不了兼容性，只能走「恢复备份」。发版时按实际 tag 确认。
 */
export const MIN_ROLLBACK_TAG = "v1.3.0-beta.13";

/** 迁移身份：优先用 journal 的 when（跨版本稳定），其次用 tag。 */
function migrationKey(migration) {
  if (typeof migration === "string") return migration ? `tag:${migration}` : null;
  if (!migration || typeof migration !== "object") return null;
  if (typeof migration.when === "number" && Number.isFinite(migration.when)) {
    return `when:${migration.when}`;
  }
  if (typeof migration.tag === "string" && migration.tag) return `tag:${migration.tag}`;
  return null;
}

function migrationLabel(migration) {
  if (typeof migration === "string") return migration;
  if (migration && typeof migration === "object" && typeof migration.tag === "string") {
    return migration.tag;
  }
  return String(migration);
}

/** 去重且保持声明顺序；非法条目直接丢弃（不猜测）。 */
function normalizeMigrations(migrations) {
  if (!Array.isArray(migrations)) return null;
  const seen = new Set();
  const items = [];
  for (const migration of migrations) {
    const key = migrationKey(migration);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    items.push({
      key,
      label: migrationLabel(migration),
      additive:
        typeof migration === "object" && migration !== null && migration.compatibility === "additive",
    });
  }
  return items;
}

function parseTag(tag) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/.exec(String(tag));
  return match ? { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? null } : null;
}

function comparePre(left, right) {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  const l = left.split(".");
  const r = right.split(".");
  for (let i = 0; i < Math.max(l.length, r.length); i += 1) {
    if (l[i] === undefined) return -1;
    if (r[i] === undefined) return 1;
    const ln = /^\d+$/.test(l[i]);
    const rn = /^\d+$/.test(r[i]);
    if (ln && rn && Number(l[i]) !== Number(r[i])) return Number(l[i]) < Number(r[i]) ? -1 : 1;
    if (!(ln && rn) && l[i] !== r[i]) return l[i] < r[i] ? -1 : 1;
  }
  return 0;
}

/** 早于 MIN_ROLLBACK_TAG；无法解析的 tag 不在这里拦，交给清单判断。 */
function isOlderThanMin(tag) {
  const a = parseTag(tag);
  const b = parseTag(MIN_ROLLBACK_TAG);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] < b.core[i];
  }
  return comparePre(a.pre, b.pre) < 0;
}

function pinTagStep(targetTag) {
  return {
    action: "pin-tag",
    description: `把 IMAGE_TAG 固定为 ${targetTag}`,
    command: `sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=${targetTag}/" docker/.env.production`,
  };
}

const RECREATE_STEP = {
  action: "recreate",
  description: "重建 web/worker 等服务容器（api 最后重启）",
  command: "docker compose up -d --force-recreate --no-deps <services>",
};

const HEALTH_STEP = {
  action: "health",
  description: "API 重启后轮询 /health/ready，直到返回 200",
  command: "curl -fsS http://127.0.0.1:30001/health/ready",
};

/**
 * 计算回滚计划。
 * @param {{
 *   mode?: string,
 *   targetTag?: string | null,
 *   currentMigrations?: Array<{tag: string, when?: number}> | string[] | null,
 *   targetMigrations?: Array<{tag: string, when?: number}> | string[] | null,
 *   backupFile?: string | null,
 * }} input
 * @returns {{
 *   mode: string,
 *   allowed: boolean,
 *   reason: string,
 *   steps: Array<{action: string, description: string, command?: string}>,
 *   dataLoss: boolean,
 *   warnings: string[],
 *   targetTag: string | null,
 *   backupFile: string | null,
 *   blockingMigrations: string[],
 *   currentMigrations: string[],
 *   targetMigrations: string[] | null,
 * }}
 */
export function buildRollbackPlan({
  mode = COMPATIBLE_MODE,
  targetTag = null,
  currentMigrations = [],
  targetMigrations = null,
  backupFile = null,
} = {}) {
  const current = normalizeMigrations(currentMigrations) ?? [];
  const target = normalizeMigrations(targetMigrations);
  const targetTagValue = typeof targetTag === "string" && targetTag ? targetTag : null;
  const backup = typeof backupFile === "string" && backupFile ? backupFile : null;
  const base = {
    mode,
    targetTag: targetTagValue,
    backupFile: backup,
    blockingMigrations: [],
    toleratedMigrations: [],
    currentMigrations: current.map((item) => item.label),
    targetMigrations: target === null ? null : target.map((item) => item.label),
  };

  if (mode === RESTORE_MODE) {
    if (!backup) {
      return {
        ...base,
        allowed: false,
        reason: RESTORE_REASONS.missing,
        steps: [],
        dataLoss: false,
        warnings: ["没有可用的备份文件：先用「更新（含备份）」生成备份，或手动执行 scripts/backup.mjs"],
      };
    }
    return {
      ...base,
      allowed: true,
      reason: RESTORE_REASONS.allowed,
      dataLoss: true,
      warnings: [DATA_LOSS_NOTICE],
      steps: [
        {
          action: "restore-database",
          description: `由独立 updater 停止 API 与 worker 后，用 ${backup} 覆盖当前数据库（psql -v ON_ERROR_STOP=1）`,
          command: `docker run --rm --detach --entrypoint /bin/sh <api-image> -c 'docker compose stop api analysis-worker index-worker scheduler scan-worker && docker compose exec -T postgres psql -v ON_ERROR_STOP=1 -f ${backup}'`,
        },
        ...(targetTagValue ? [pinTagStep(targetTagValue)] : []),
        RECREATE_STEP,
        HEALTH_STEP,
      ],
    };
  }

  if (mode !== COMPATIBLE_MODE) {
    return {
      ...base,
      allowed: false,
      reason: COMPATIBLE_REASONS.invalidMode,
      steps: [],
      dataLoss: false,
      warnings: [`不支持的回滚模式：${String(mode)}（仅 compatible / restore）`],
    };
  }

  if (!targetTagValue) {
    return {
      ...base,
      allowed: false,
      reason: COMPATIBLE_REASONS.targetMissing,
      steps: [],
      dataLoss: false,
      warnings: ["没有指定回滚目标版本"],
    };
  }

  if (target === null && isOlderThanMin(targetTagValue)) {
    return {
      ...base,
      allowed: false,
      reason: COMPATIBLE_REASONS.targetTooOld,
      steps: [],
      dataLoss: false,
      warnings: [
        `${targetTagValue} 早于 ${MIN_ROLLBACK_TAG}，这些版本没有迁移声明，无法保留数据回滚；只能使用「恢复备份」`,
      ],
    };
  }

  if (target === null) {
    return {
      ...base,
      allowed: false,
      reason: COMPATIBLE_REASONS.targetUnknown,
      steps: [],
      dataLoss: false,
      warnings: [
        `无法读取 ${targetTagValue} 镜像声明的迁移集合（镜像过旧或缺少 schema-manifest.json）：不能确认旧镜像认识当前 schema，请人工确认后使用「恢复备份」`,
      ],
    };
  }

  const targetKeys = new Set(target.map((item) => item.key));
  const extra = current.filter((item) => !targetKeys.has(item.key));
  const blocking = extra.filter((item) => !item.additive).map((item) => item.label);
  const tolerated = extra.filter((item) => item.additive).map((item) => item.label);
  if (blocking.length > 0) {
    return {
      ...base,
      allowed: false,
      reason: COMPATIBLE_REASONS.incompatible,
      blockingMigrations: blocking,
      toleratedMigrations: tolerated,
      steps: [],
      dataLoss: false,
      warnings: [
        `当前数据库已应用 ${blocking.join(", ")}，${targetTagValue} 镜像未声明这些迁移，且它们不是纯新增（可能删改了表结构）：兼容回滚会得到 schema 不匹配的旧进程`,
        "如需回滚，只能使用「恢复备份」（显式确认，会丢失备份后的新数据）",
      ],
    };
  }

  return {
    ...base,
    allowed: true,
    reason: COMPATIBLE_REASONS.allowed,
    toleratedMigrations: tolerated,
    dataLoss: false,
    warnings:
      tolerated.length > 0
        ? [KEEP_DATA_NOTICE, `${tolerated.join(", ")} 只新增了表 / 列 / 索引，旧版本会忽略它们`]
        : [KEEP_DATA_NOTICE],
    steps: [
      pinTagStep(targetTagValue),
      RECREATE_STEP,
      HEALTH_STEP,
      {
        action: "keep-database",
        description: "不执行任何 SQL 恢复：数据库与新数据保持不变",
      },
    ],
  };
}

/* ---------- CLI（update.sh / 人工排查） ---------- */

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  let input;
  try {
    input = JSON.parse((await readStdin()).trim() || "{}");
  } catch {
    console.error("rollback-plan: stdin must be a JSON object");
    process.exit(2);
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    console.error("rollback-plan: stdin must be a JSON object");
    process.exit(2);
  }
  process.stdout.write(`${JSON.stringify(buildRollbackPlan(input))}\n`);
}

/** 仅在直接执行时读 stdin；被 import 时保持纯函数语义。 */
const invokedDirectly =
  typeof process.argv[1] === "string" &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) await main();
