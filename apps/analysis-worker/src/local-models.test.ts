import { describe, expect, it } from "vitest";
import {
  localModelEnabled,
  loadLocalCandidates,
  type LocalModelConfig,
} from "./local-models.js";

function localConfig(
  overrides: Partial<LocalModelConfig> = {},
): LocalModelConfig {
  return {
    runtime: "local",
    localLlmBaseUrl: "http://127.0.0.1:11434/v1",
    localLlmModel: "qwen2.5-14b-instruct",
    ...overrides,
  };
}

describe("local model configuration", () => {
  it("enables the local pipeline only in local mode with both URL and model", () => {
    expect(localModelEnabled(localConfig())).toBe(true);
    expect(localModelEnabled(localConfig({ runtime: "server" }))).toBe(false);
    expect(localModelEnabled(localConfig({ localLlmBaseUrl: undefined }))).toBe(
      false,
    );
    expect(localModelEnabled(localConfig({ localLlmModel: undefined }))).toBe(
      false,
    );
    expect(localModelEnabled(localConfig({ localLlmModel: "  " }))).toBe(false);
  });

  it("returns a single openai-compatible candidate for the configured model", () => {
    expect(loadLocalCandidates(localConfig())).toEqual([
      {
        provider: "openai-compatible",
        model: "qwen2.5-14b-instruct",
        accountName: "local",
      },
    ]);
  });

  it("returns no candidates when the local pipeline is disabled", () => {
    expect(loadLocalCandidates(localConfig({ runtime: "server" }))).toEqual([]);
    expect(
      loadLocalCandidates(localConfig({ localLlmBaseUrl: undefined })),
    ).toEqual([]);
  });
});
