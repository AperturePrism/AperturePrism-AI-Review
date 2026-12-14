import { describe, expect, it } from "vitest";
import { SHARED_CASES } from "./rollback-plan.cases.mjs";
import {
  buildRollbackPlan,
  COMPATIBLE_REASONS,
  KEEP_DATA_NOTICE,
  RESTORE_REASONS,
} from "./rollback-plan.mjs";

const migrations = (...tags) => tags.map((tag, index) => ({ tag, when: 1000 + index }));

const CURRENT = migrations("0023_a", "0024_b", "0025_c");
const TARGET_SAME = migrations("0023_a", "0024_b", "0025_c");
const TARGET_OLDER = migrations("0023_a", "0024_b");
const TARGET_WITH_EXTRA = migrations("0023_a", "0024_b", "0025_c", "0026_d");

describe("compatible rollback（保留数据）", () => {
  it("allows switching the image when the applied set is a subset of the target", () => {
    const plan = buildRollbackPlan({
      targetTag: "v1.2.15",
      currentMigrations: TARGET_OLDER,
      targetMigrations: TARGET_WITH_EXTRA,
    });
    expect(plan).toMatchObject({
      mode: "compatible",
      allowed: true,
      reason: COMPATIBLE_REASONS.allowed,
      dataLoss: false,
      blockingMigrations: [],
      targetTag: "v1.2.15",
    });
    expect(plan.warnings).toEqual([KEEP_DATA_NOTICE]);
    expect(plan.steps.map((step) => step.action)).toEqual([
      "pin-tag",
      "recreate",
      "health",
      "keep-database",
    ]);
    expect(JSON.stringify(plan.steps)).not.toMatch(/psql/i);
  });

  it("allows an identical migration set", () => {
    expect(
      buildRollbackPlan({ targetTag: "v1.3.0", currentMigrations: CURRENT, targetMigrations: TARGET_SAME }),
    ).toMatchObject({ allowed: true, dataLoss: false });
  });

  it("refuses when the database has migrations the old image does not declare", () => {
    const plan = buildRollbackPlan({
      targetTag: "v1.2.15",
      currentMigrations: CURRENT,
      targetMigrations: TARGET_OLDER,
    });
    expect(plan).toMatchObject({
      allowed: false,
      reason: COMPATIBLE_REASONS.incompatible,
      dataLoss: false,
      steps: [],
      blockingMigrations: ["0025_c"],
    });
    expect(plan.warnings.join("\n")).toContain("恢复备份");
  });

  it("compares by journal timestamp so renamed tags in a rebuild still match", () => {
    const renamed = [
      { tag: "0023_a", when: 1000 },
      { tag: "0025_c", when: 1002 },
    ];
    expect(
      buildRollbackPlan({ targetTag: "v1.2.15", currentMigrations: CURRENT, targetMigrations: renamed }),
    ).toMatchObject({ allowed: false, blockingMigrations: ["0024_b"] });
  });

  it("refuses when the image declares no migration set (older image without manifest)", () => {
    const plan = buildRollbackPlan({
      targetTag: "v1.3.0-beta.14",
      currentMigrations: CURRENT,
      targetMigrations: null,
    });
    expect(plan).toMatchObject({
      allowed: false,
      reason: COMPATIBLE_REASONS.targetUnknown,
      steps: [],
    });
    expect(plan.targetMigrations).toBeNull();
  });

  it("refuses without a target tag", () => {
    expect(
      buildRollbackPlan({ currentMigrations: CURRENT, targetMigrations: TARGET_SAME }),
    ).toMatchObject({ allowed: false, reason: COMPATIBLE_REASONS.targetMissing });
  });

  it("rejects an unknown mode instead of guessing", () => {
    expect(buildRollbackPlan({ mode: "downgrade", targetTag: "v1" })).toMatchObject({
      allowed: false,
      reason: COMPATIBLE_REASONS.invalidMode,
      steps: [],
    });
  });
});

describe("restore rollback（破坏性兜底）", () => {
  it("requires an explicit backup file", () => {
    const plan = buildRollbackPlan({ mode: "restore", targetTag: "v1.2.15" });
    expect(plan).toMatchObject({ allowed: false, reason: RESTORE_REASONS.missing, dataLoss: false, steps: [] });
  });

  it("plans stop → restore → tag → recreate → health and flags data loss", () => {
    const plan = buildRollbackPlan({
      mode: "restore",
      targetTag: "v1.2.15",
      backupFile: "/app/backups/2026.sql",
      currentMigrations: CURRENT,
      targetMigrations: TARGET_OLDER,
    });
    expect(plan).toMatchObject({
      mode: "restore",
      allowed: true,
      reason: RESTORE_REASONS.allowed,
      dataLoss: true,
      backupFile: "/app/backups/2026.sql",
    });
    expect(plan.steps.map((step) => step.action)).toEqual([
      "restore-database",
      "pin-tag",
      "recreate",
      "health",
    ]);
    expect(plan.steps[0].description).toMatch(/独立 updater/);
    expect(plan.steps[0].command).toMatch(/detach/);
    expect(plan.warnings.join("\n")).toMatch(/丢失/);
    // 恢复备份是唯一允许在 schema 不兼容时使用的路径。
    expect(plan.steps.find((step) => step.action === "restore-database")?.command).toContain(
      "ON_ERROR_STOP=1",
    );
  });

  it("ignores compatibility but still needs a tag for the image switch", () => {
    const plan = buildRollbackPlan({ mode: "restore", backupFile: "/app/backups/a.sql" });
    expect(plan).toMatchObject({ allowed: true, targetTag: null });
    expect(plan.steps.map((step) => step.action)).not.toContain("pin-tag");
  });
});

describe("共享判定用例（与 apps/api 的 TS 规则同跑）", () => {
  it.each(SHARED_CASES.map((item) => [item.name, item]))("%s", (_name, item) => {
    expect(buildRollbackPlan(item.input)).toMatchObject(item.expected);
  });
});
