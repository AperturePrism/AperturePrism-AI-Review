import { describe, expect, it } from "vitest";
import type { GitHubIssue } from "../../../packages/github-adapter/src/index.js";
import { extractIssueKeywords } from "./index-handler.js";

function issue(overrides: Partial<GitHubIssue> = {}): GitHubIssue {
  return {
    number: 42,
    title: "Crash in src/server.ts",
    body: "App v1.2.3 crashes with E_CONN_REFUSED.\n\nTypeError at foo.bar (server.ts:10:2)\nSteps to reproduce: run npm start",
    state: "open",
    author: "octocat",
    labels: ["bug"],
    htmlUrl: "https://github.com/octo/demo/issues/42",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

describe("extractIssueKeywords", () => {
  it("extracts versions, error codes, paths and reproduction signals", () => {
    const keywords = extractIssueKeywords(issue());
    expect(keywords.versions).toContain("1.2.3");
    expect(keywords.errorCodes).toContain("E_CONN_REFUSED");
    expect(keywords.paths).toContain("src/server.ts");
    expect(keywords.hasStackTrace).toBe(true);
    expect(keywords.hasReproduction).toBe(true);
    expect(keywords.contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic for unchanged content", () => {
    expect(extractIssueKeywords(issue()).contentHash).toBe(
      extractIssueKeywords(issue()).contentHash,
    );
  });

  it("returns empty keyword lists for a minimal issue", () => {
    const keywords = extractIssueKeywords(
      issue({ title: "Question", body: "How do I configure this?" }),
    );
    expect(keywords.versions).toEqual([]);
    expect(keywords.errorCodes).toEqual([]);
    expect(keywords.paths).toEqual([]);
    expect(keywords.hasStackTrace).toBe(false);
    expect(keywords.hasReproduction).toBe(false);
  });
});
