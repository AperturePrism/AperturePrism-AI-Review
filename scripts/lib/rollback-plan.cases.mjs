/**
 * 兼容回滚判定的共享用例：scripts/lib/rollback-plan.test.mjs（shell 侧规则）与
 * apps/api/src/rollback.test.ts（TS 镜像规则）跑同一组，保证两份实现不会漂移。
 */
const m = (tag, when, compatibility) => ({ tag, when, ...(compatibility ? { compatibility } : {}) });

const BASE = [m("0001_a", 1, "breaking"), m("0002_b", 2, "additive")];

export const SHARED_CASES = [
  {
    name: "额外迁移全是 additive：允许，数据保留",
    input: {
      targetTag: "v1.3.0-beta.14",
      currentMigrations: [...BASE, m("0003_c", 3, "additive"), m("0004_d", 4, "additive")],
      targetMigrations: BASE,
    },
    expected: { allowed: true, reason: "schema_compatible", dataLoss: false, blockingMigrations: [], toleratedMigrations: ["0003_c", "0004_d"] },
  },
  {
    name: "额外迁移含 breaking：拒绝，只列出 breaking 的",
    input: {
      targetTag: "v1.3.0-beta.14",
      currentMigrations: [...BASE, m("0003_c", 3, "additive"), m("0004_d", 4, "breaking")],
      targetMigrations: BASE,
    },
    expected: { allowed: false, reason: "schema_incompatible", blockingMigrations: ["0004_d"], toleratedMigrations: ["0003_c"] },
  },
  {
    name: "额外迁移性质未知（没有 compatibility）：按 breaking 拒绝",
    input: {
      targetTag: "v1.3.0-beta.14",
      currentMigrations: [...BASE, { tag: "0003_c", when: 3 }],
      targetMigrations: BASE,
    },
    expected: { allowed: false, reason: "schema_incompatible", blockingMigrations: ["0003_c"], toleratedMigrations: [] },
  },
  {
    name: "目标已经认识的 breaking 迁移不算阻塞",
    input: {
      targetTag: "v1.3.0-beta.14",
      currentMigrations: BASE,
      targetMigrations: BASE,
    },
    expected: { allowed: true, reason: "schema_compatible", blockingMigrations: [], toleratedMigrations: [] },
  },
  {
    name: "目标早于 MIN_ROLLBACK_TAG 且没有清单：target_too_old",
    input: { targetTag: "v1.3.0-beta.10", currentMigrations: BASE, targetMigrations: null },
    expected: { allowed: false, reason: "target_too_old" },
  },
  {
    name: "目标不早于 MIN_ROLLBACK_TAG 但没有清单：target_schema_unknown",
    input: { targetTag: "v1.3.0-beta.14", currentMigrations: BASE, targetMigrations: null },
    expected: { allowed: false, reason: "target_schema_unknown" },
  },
  {
    name: "早的版本只要给出了清单就按清单判断",
    input: { targetTag: "v1.2.15", currentMigrations: BASE, targetMigrations: BASE },
    expected: { allowed: true, reason: "schema_compatible" },
  },
];
