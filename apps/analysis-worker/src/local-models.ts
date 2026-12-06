/**
 * 本地单机模型候选：不查询数据库，直接从配置推导。
 * server 模式保持原有 model_role_policies 路径，本模块不参与。
 */
import type { AppConfig } from "../../../packages/config/src/index.js";
import type { ModelCandidate } from "../../../packages/domain/src/index.js";

/** 只依赖判断本地链路所需的配置字段，便于单元测试构造最小对象。 */
export type LocalModelConfig = Pick<
  AppConfig,
  "runtime" | "localLlmBaseUrl" | "localLlmModel"
>;

/** local 模式且网关地址与模型名都配置时才启用本地分析链路。 */
export function localModelEnabled(config: LocalModelConfig): boolean {
  return (
    config.runtime === "local" &&
    typeof config.localLlmBaseUrl === "string" &&
    config.localLlmBaseUrl.trim().length > 0 &&
    typeof config.localLlmModel === "string" &&
    config.localLlmModel.trim().length > 0
  );
}

/** 本地链路只有一个候选，provider 与本地网关适配器保持一致。 */
export function loadLocalCandidates(
  config: LocalModelConfig,
): ModelCandidate[] {
  if (!localModelEnabled(config) || config.localLlmModel === undefined)
    return [];
  return [
    {
      provider: "openai-compatible",
      model: config.localLlmModel,
      accountName: "local",
    },
  ];
}
