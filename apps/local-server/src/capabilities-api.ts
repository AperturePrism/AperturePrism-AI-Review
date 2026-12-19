/**
 * 本地模式的 Agent 能力目录：内置技能与专家团队注册表，
 * 以及全局开关 `agent_team_enabled`（契约与服务器端 GET/PUT /capabilities 一致）。
 */
import type { SqliteDatabase } from "@apertureprism/database/sqlite/client";
import {
  BUILTIN_SKILLS,
  EXPERT_TEAM,
} from "../../../packages/agent-capabilities/src/index.js";
import {
  BOOLEAN_DEFAULTS,
  parseBool,
} from "../../../packages/config/src/settings-registry.js";
import { recordAudit } from "./audit-api.js";
import { getSetting, setSetting } from "./local-store.js";

const EXPERT_TEAM_SETTING = "agent_team_enabled";

/** GET /capabilities：技能目录、专家团队与当前开关状态。 */
export async function readCapabilities(db: SqliteDatabase): Promise<{
  skills: {
    id: string;
    name: string;
    appliesTo: string;
    description: string;
  }[];
  experts: { id: string; name: string; appliesTo: string }[];
  enabled: boolean;
}> {
  const enabled = parseBool(
    (await getSetting(db, EXPERT_TEAM_SETTING)) ?? undefined,
    BOOLEAN_DEFAULTS[EXPERT_TEAM_SETTING] ?? false,
  );
  return {
    skills: BUILTIN_SKILLS.map((skill) => ({
      id: skill.id,
      name: skill.name,
      appliesTo: skill.appliesTo,
      description: skill.description,
    })),
    experts: EXPERT_TEAM.map((expert) => ({
      id: expert.id,
      name: expert.name,
      appliesTo: expert.appliesTo,
    })),
    enabled,
  };
}

/** PUT /capabilities：保存专家团队开关并写入审计。 */
export async function saveAgentTeamEnabled(
  db: SqliteDatabase,
  enabled: boolean,
  actor = "local",
): Promise<{ status: "ok"; enabled: boolean }> {
  await setSetting(db, EXPERT_TEAM_SETTING, enabled ? "true" : "false");
  await recordAudit(db, {
    actor,
    action: "capabilities.toggle",
    detail: { enabled },
  });
  return { status: "ok", enabled };
}
