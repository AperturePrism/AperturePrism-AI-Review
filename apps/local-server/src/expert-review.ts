/**
 * 本地模式的 Agent 专家团队：开关为全局设置 `agent_team_enabled`。
 *
 * 开启后 PR 审查改走多专家流程（各专家并行审查，再由主编合并），复用
 * packages/agent-capabilities 的专家与技能；模型沿用 pr_review 角色，
 * 不需要单独配置 expert_review。团队流程失败时由调用方回落到单模型审查。
 */
import { selectSkills } from "../../../packages/agent-capabilities/src/skills.js";
import { runExpertReview } from "../../../packages/agent-capabilities/src/orchestrate.js";
import {
  BOOLEAN_DEFAULTS,
  parseBool,
} from "../../../packages/config/src/settings-registry.js";
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import { parsePrReview, type PrReviewResult } from "./analysis-contract.js";
import { getSetting } from "./local-store.js";
import type { ModelRuntime } from "./model-runtime.js";

const EXPERT_TEAM_SETTING = "agent_team_enabled";
const EXPERT_DEADLINE_MS = 240_000;
const EXPERT_RETRY_POLICY = {
  maxAttemptsPerCandidate: 1,
  baseDelayMs: 500,
  maxDelayMs: 5_000,
};

export async function isExpertTeamEnabled(db: SqliteDatabase): Promise<boolean> {
  return parseBool(
    (await getSetting(db, EXPERT_TEAM_SETTING)) ?? undefined,
    BOOLEAN_DEFAULTS[EXPERT_TEAM_SETTING] ?? false,
  );
}

/**
 * 专家团队审查。返回本地契约下的审查结果；团队流程没能产出合法结果时返回 null。
 * `rendered` 是已围栏的不可信变更上下文，`repoMemory` 为已围栏的仓库记忆。
 */
export async function reviewWithExpertTeam(
  model: ModelRuntime,
  input: { rendered: string; repoMemory?: string | undefined },
  signal: AbortSignal,
): Promise<PrReviewResult | null> {
  const outcome = await runExpertReview(
    {
      adapters: model.adapters,
      candidates: model.candidates,
      deadlineMs: EXPERT_DEADLINE_MS,
      retryPolicy: EXPERT_RETRY_POLICY,
      signal,
    },
    {
      appliesTo: "pr",
      rendered: input.rendered,
      skills: selectSkills("pr", input.rendered),
      ...(input.repoMemory ? { repoMemory: input.repoMemory } : {}),
    },
  );
  if (outcome.outcome !== "valid") return null;
  const parsed = parsePrReview(JSON.stringify(outcome.review));
  return parsed.ok ? parsed.value : null;
}
