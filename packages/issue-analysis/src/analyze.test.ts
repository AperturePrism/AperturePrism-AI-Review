import { describe, expect, it, vi } from "vitest";
import type {
  ModelCandidate,
  ModelProviderAdapter,
} from "../../../packages/domain/src/index.js";
import type { IssueContext } from "./context.js";
import { CODE_ACCESS_UNKNOWN_PATH, type IssueResultSection } from "./prompt.js";
import { buildIssueAnalysisComment } from "./comment.js";
import { analyzeIssue, type IssueAnalyzerOptions } from "./analyze.js";

const candidate: ModelCandidate = {
  provider: "provider-a",
  model: "model-a",
  accountName: "account-a",
};

const fallback: ModelCandidate = {
  provider: "provider-b",
  model: "model-b",
  accountName: "account-b",
};

/**
 * 复现步骤的原文摘录：既满足 evidence kind 的结构校验（多步列表），也确实
 * 逐字出现在下面 context 的正文里，才能通过默认的 enforce 引用校验。
 */
const reproStepsExcerpt = "1. rm config.json\n2. npm start\n3. crash on boot";

const validIssueJson = JSON.stringify({
  contractVersion: "issue-analysis/v1",
  category: "bug",
  summary: "The app crashes on startup when the config file is missing.",
  severity: "S0",
  priority: "P0",
  quality: "complete",
  evidence: [
    {
      kind: "reproduction_steps",
      excerpt: reproStepsExcerpt,
    },
  ],
  missingInformation: [],
  suggestedLabels: ["bug"],
  suggestedActions: ["Reproduce on a clean checkout."],
  confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
});

const context: IssueContext = {
  repository: { owner: "o", name: "r" },
  installationId: "42",
  issue: {
    number: 7,
    title: "Crash",
    body: `Crash on startup.\n\n${reproStepsExcerpt}`,
    state: "open",
    htmlUrl: "https://github.test/o/r/issues/7",
    author: "alice",
    createdAt: "2026-08-17T00:00:00Z",
    updatedAt: "2026-08-17T01:00:00Z",
    labels: [],
  },
  comments: [],
  degraded: [],
  estimatedTokens: 10,
  images: [],
};

function scriptedAdapter(provider: string, contents: readonly string[]) {
  let calls = 0;
  const adapter: ModelProviderAdapter = {
    provider,
    invoke: async () => {
      const content = contents[Math.min(calls, contents.length - 1)] ?? "";
      calls += 1;
      return { content, usage: { inputTokens: 10, outputTokens: 5 } };
    },
  };
  return { adapter, calls: () => calls };
}

function options(
  adapters: ModelProviderAdapter[],
  candidates: readonly ModelCandidate[],
): IssueAnalyzerOptions {
  return {
    adapters: new Map(adapters.map((entry) => [entry.provider, entry])),
    candidates,
    deadlineMs: 10_000,
    retryPolicy: {
      maxAttemptsPerCandidate: 1,
      baseDelayMs: 10,
      maxDelayMs: 100,
    },
    now: () => 0,
    sleep: async () => undefined,
  };
}

describe("issue analysis orchestration", () => {
  it("returns a graded analysis for valid model output", async () => {
    const { adapter } = scriptedAdapter("provider-a", [validIssueJson]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.category).toBe("bug");
    expect(outcome.analysis.result.severity).toBe("S0");
    expect(outcome.analysis.result.priority).toBe("P0");
    expect(outcome.analysis.adjustments).toEqual([]);
    expect(outcome.analysis.assessment).toEqual({
      claimedSeverity: "S0",
      claimedPriority: "P0",
      evidenceLevel: "reported",
    });
    expect(outcome.analysis.evidenceGaps).toEqual([]);
    expect(outcome.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(outcome.durationMs).toBe(0);
  });

  it("downgrades high grades without substantive evidence via the server rules", async () => {
    const unsubstantiated = JSON.stringify({
      contractVersion: "issue-analysis/v1",
      category: "bug",
      summary: "Something breaks.",
      severity: "S0",
      priority: "P0",
      quality: "complete",
      evidence: [{ kind: "impact_scope", excerpt: "All users are affected." }],
      missingInformation: [],
      suggestedLabels: [],
      suggestedActions: [],
      confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
    });
    const { adapter } = scriptedAdapter("provider-a", [unsubstantiated]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.severity).toBe("unknown");
    expect(outcome.analysis.result.priority).toBe("needs_triage");
    expect(outcome.analysis.adjustments.length).toBeGreaterThan(0);
    expect(outcome.analysis.assessment).toEqual({
      claimedSeverity: "S0",
      claimedPriority: "P0",
      evidenceLevel: "none",
    });
    expect(outcome.analysis.evidenceGaps).toEqual([
      expect.objectContaining({ field: "severity", claimed: "S0" }),
      expect.objectContaining({ field: "priority", claimed: "P0" }),
    ]);
  });

  it("lets a high-grade critic only downgrade and counts its usage", async () => {
    const critique = JSON.stringify({
      verdict: "downgrade",
      downgradeSeverity: true,
      downgradePriority: false,
      reason: "日志只证明启动报错，不能证明 S0 的灾难性影响",
      missingChecks: ["补一份实际数据损坏的记录"],
    });
    const { adapter, calls } = scriptedAdapter("provider-a", [
      validIssueJson,
      critique,
    ]);
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        critic: { enabled: true, candidates: [candidate] },
      },
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(calls()).toBe(2);
    expect(outcome.analysis.result.severity).toBe("unknown");
    expect(outcome.analysis.result.priority).toBe("P0");
    expect(outcome.analysis.assessment?.claimedSeverity).toBe("S0");
    expect(outcome.analysis.critique?.verdict).toBe("downgrade");
    expect(outcome.analysis.critique?.missingChecks).toEqual([
      "补一份实际数据损坏的记录",
    ]);
    expect(outcome.analysis.evidenceGaps).toHaveLength(1);
    expect(outcome.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
    expect(
      outcome.analysis.adjustments.some((item) =>
        item.reason.includes("高等级复核"),
      ),
    ).toBe(true);
  });

  it("fails open when the high-grade critic returns malformed output", async () => {
    const { adapter } = scriptedAdapter("provider-a", [
      validIssueJson,
      "not a critique",
    ]);
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        critic: { enabled: true, candidates: [candidate] },
      },
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.severity).toBe("S0");
    expect(outcome.analysis.result.priority).toBe("P0");
    expect(outcome.analysis.critique).toBeUndefined();
  });

  it("keeps the claimed grade while dropping unverified root-cause locations", async () => {
    const output = JSON.parse(validIssueJson) as Record<string, unknown>;
    output.rootCauseHypotheses = [
      {
        mechanism: "Missing config causes startup to read undefined.",
        supportingEvidence: ["crash on boot"],
        codeLocations: [
          { path: "src/app.ts", locator: "bootstrap" },
          { path: "src/missing.ts" },
          { path: "src/app.ts", locator: "L999" },
        ],
        discriminatingCheck:
          "Restore config.json and restart; the crash disappears.",
        confidence: 0.8,
      },
      {
        mechanism: "The launcher passes an empty path.",
        confidence: 0.4,
      },
    ];
    const { adapter } = scriptedAdapter("provider-a", [JSON.stringify(output)]);
    const outcome = await analyzeIssue(options([adapter], [candidate]), {
      ...context,
      preloadedFiles: [
        {
          path: "src/app.ts",
          content:
            "export function bootstrap() {\n  const config = readConfig();\n}\n",
        },
      ],
    });

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.rootCauseHypotheses).toHaveLength(2);
    expect(
      outcome.analysis.result.rootCauseHypotheses?.[0]?.codeLocations,
    ).toEqual([{ path: "src/app.ts", locator: "bootstrap" }]);
    expect(
      outcome.analysis.result.rootCauseHypotheses?.[1]?.codeLocations,
    ).toEqual([]);
    expect(outcome.analysis.adjustments).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          field: "rootCauseHypotheses",
          from: "with-codeLocations",
          to: "without-unverified-locations",
        }),
      ]),
    );
    expect(
      outcome.analysis.adjustments.some((item) => item.field === "severity"),
    ).toBe(false);
  });

  it("performs one bounded repair and accepts the corrected output", async () => {
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "not valid json",
      validIssueJson,
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.category).toBe("bug");
    expect(outcome.attempts).toHaveLength(2);
    // Both the failed main call and the successful repair consumed tokens.
    expect(outcome.usage).toEqual({ inputTokens: 20, outputTokens: 10 });
  });

  it("reports invalid when the repair also fails, without publishing a decision", async () => {
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "not valid json",
      JSON.stringify({ contractVersion: "wrong" }),
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("invalid");
  });

  it("publishes the raw defect list for an external code-review request when schema repair keeps failing (#60)", async () => {
    // 外部仓库代码审查请求：正文指向别的仓库并请 bot 找 bug。
    const reviewContext: IssueContext = {
      ...context,
      issue: {
        ...context.issue,
        body: "https://github.com/other/plugin/issues/17\n让bot找代码中的bug时，未说出任何bug",
      },
    };
    // main 与 repair 都是自由格式缺陷清单，无法通过 JSON 契约。
    const rawList =
      "1. main.py 第 12 行：缺失 import re，调用 re.match 会抛 NameError。\n" +
      "2. 第 40 行：except 捕获范围过宽，吞掉了真实错误。";
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "Not JSON at all",
      rawList,
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      reviewContext,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.summary).toBe(rawList);
    expect(outcome.analysis.result.category).toBe("bug");
    expect(outcome.analysis.result.severity).toBe("unknown");
    // 标注降级原因，供评论 / 结果页向用户说明这不是结构化分析。
    expect(
      outcome.analysis.adjustments.some((a) => a.field === "severity"),
    ).toBe(true);
  });

  it("still reports invalid for non-review issues when repair keeps failing (#60 regression)", async () => {
    // 普通缺陷报告：即使 repair 失败也不走宽松降级，保持 invalid。
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "not valid json",
      JSON.stringify({ contractVersion: "wrong" }),
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("invalid");
  });

  it("does not attempt lenient publish when repair output is empty (#60)", async () => {
    const reviewContext: IssueContext = {
      ...context,
      issue: {
        ...context.issue,
        body: "https://github.com/other/plugin/issues/3\n帮我检查 main.py 的 bug",
      },
    };
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "Not JSON at all",
      "", // repair 返回空：没有可发布的内容。
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      reviewContext,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("invalid");
  });

  it("strips reasoning-model thinking prose from the lenient review list (#60)", async () => {
    const reviewContext: IssueContext = {
      ...context,
      issue: {
        ...context.issue,
        body: "https://github.com/other/plugin/issues/17\n帮我看一下main.py代码里的bug",
      },
    };
    // repair 输出是 reasoning 模型的思考过程混着缺陷条目（type:function 修复后实测）。
    const thinkingOutput =
      "We need output a single JSON object per contract. Must analyze issue #17 code review of main.py. " +
      "We have source provided. Need comply: category bug.\n\n" +
      "We need be careful: prior output was truncated mid-analysis and invalid JSON. Now produce valid JSON.\n\n" +
      "Let's enumerate defects in main.py based on code:\n" +
      "- `__init__`: on Windows, asyncio.set_event_loop_policy may raise RuntimeError.\n" +
      "- bili_analyze: parameters bvid/up_id are never used. Dead code.\n" +
      "- bili_config tells user use /bili_config_set but no such command defined.";
    const { adapter, calls } = scriptedAdapter("provider-a", [
      "Not JSON at all",
      thinkingOutput,
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      reviewContext,
    );

    expect(calls()).toBe(2);
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    const summary = outcome.analysis.result.summary;
    // 保留真实缺陷条目（列表项）。
    expect(summary).toContain("`__init__`: on Windows");
    expect(summary).toContain("bili_config tells user");
    // 思考样板 / 复述任务的行被剥离。
    expect(summary).not.toContain("We need output a single JSON object");
    expect(summary).not.toContain("Now produce valid JSON");
  });

  it("falls over to another candidate when the primary provider is missing", async () => {
    const { adapter } = scriptedAdapter("provider-b", [validIssueJson]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate, fallback]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.candidate).toEqual(fallback);
  });
});

describe("结果区块后置过滤", () => {
  const richIssueJson = JSON.stringify({
    contractVersion: "issue-analysis/v1",
    category: "bug",
    summary: "crash",
    severity: "S0",
    priority: "P0",
    quality: "complete",
    suggestedTitle: "Crash on startup",
    probableCause: "missing config",
    troubleshooting: ["create a default config file"],
    proposedChanges: [{ path: "src/main.ts", change: "add default config" }],
    evidence: [{ kind: "reproduction_steps", excerpt: reproStepsExcerpt }],
    missingInformation: ["OS version", "runtime version"],
    suggestedLabels: ["bug"],
    suggestedActions: ["reproduce on a clean checkout"],
    confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
  });

  it("缺省不传 sections 时保留全部字段", async () => {
    const { adapter } = scriptedAdapter("provider-a", [richIssueJson]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.missingInformation).toEqual([
      "OS version",
      "runtime version",
    ]);
    expect(outcome.analysis.result.suggestedActions).toEqual([
      "reproduce on a clean checkout",
    ]);
  });

  it("关闭的区块在校验后被强制清空，其余区块保留", async () => {
    const { adapter } = scriptedAdapter("provider-a", [richIssueJson]);
    // 模拟默认设置：关闭 missing_information、suggested_actions 与 suggested_assignee。
    const sections = new Set<IssueResultSection>([
      "summary",
      "suggested_title",
      "probable_cause",
      "troubleshooting",
      "evidence",
      "suggested_labels",
      "proposed_changes",
    ]);
    const outcome = await analyzeIssue(
      { ...options([adapter], [candidate]), sections },
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.missingInformation).toEqual([]);
    expect(outcome.analysis.result.suggestedActions).toEqual([]);
    expect(outcome.analysis.result.suggestedAssignee).toBeUndefined();
    // 保留的区块不受影响。
    expect(outcome.analysis.result.probableCause).toBe("missing config");
    expect(outcome.analysis.result.proposedChanges).toEqual([
      { path: "src/main.ts", change: "add default config" },
    ]);
    expect(outcome.analysis.result.evidence).toHaveLength(1);
    expect(outcome.analysis.result.summary).toBe("crash");
  });

  it("关闭建议标题 / 可能原因等可选字段时整个字段被移除", async () => {
    const { adapter } = scriptedAdapter("provider-a", [richIssueJson]);
    const sections = new Set<IssueResultSection>([
      "summary",
      "troubleshooting",
      "evidence",
      "missing_information",
      "suggested_labels",
      "proposed_changes",
      "suggested_actions",
    ]);
    const outcome = await analyzeIssue(
      { ...options([adapter], [candidate]), sections },
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.suggestedTitle).toBeUndefined();
    expect(outcome.analysis.result.probableCause).toBeUndefined();
  });

  it("开启 suggested_assignee 时保留值，关闭时强制移除字段", async () => {
    const richWithAssignee = JSON.stringify({
      contractVersion: "issue-analysis/v1",
      category: "bug",
      summary: "crash",
      severity: "S0",
      priority: "P0",
      quality: "complete",
      suggestedTitle: "Crash on startup",
      probableCause: "missing config",
      troubleshooting: ["create a default config file"],
      proposedChanges: [{ path: "src/main.ts", change: "add default config" }],
      evidence: [{ kind: "reproduction_steps", excerpt: reproStepsExcerpt }],
      missingInformation: ["OS version"],
      suggestedLabels: ["bug"],
      suggestedActions: ["reproduce on a clean checkout"],
      suggestedAssignee: "bb0813",
      confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
    });

    // 开启 suggested_assignee 时保留值
    const { adapter: adapterOn } = scriptedAdapter("provider-a", [
      richWithAssignee,
    ]);
    const sectionsOn = new Set<IssueResultSection>([
      "summary",
      "suggested_assignee",
    ]);
    const outcomeOn = await analyzeIssue(
      { ...options([adapterOn], [candidate]), sections: sectionsOn },
      context,
    );
    expect(outcomeOn.outcome).toBe("valid");
    if (outcomeOn.outcome !== "valid") return;
    expect(outcomeOn.analysis.result.suggestedAssignee).toBe("bb0813");

    // 关闭 suggested_assignee 时整个字段被移除（undefined）
    const { adapter: adapterOff } = scriptedAdapter("provider-a", [
      richWithAssignee,
    ]);
    const sectionsOff = new Set<IssueResultSection>(["summary"]);
    const outcomeOff = await analyzeIssue(
      { ...options([adapterOff], [candidate]), sections: sectionsOff },
      context,
    );
    expect(outcomeOff.outcome).toBe("valid");
    if (outcomeOff.outcome !== "valid") return;
    expect(outcomeOff.analysis.result.suggestedAssignee).toBeUndefined();
  });
});

describe("按类别分组的 Issue 结果区块 (#28)", () => {
  const featureIssueJson = JSON.stringify({
    contractVersion: "issue-analysis/v1",
    category: "feature",
    summary: "Add a dark mode toggle.",
    severity: "unknown",
    priority: "P2",
    quality: "actionable",
    proposedChanges: [{ path: "src/theme.ts", change: "add toggle" }],
    suggestedLabels: ["feature"],
    suggestedActions: ["implement toggle"],
    evidence: [],
    missingInformation: [],
    suggestedAssignee: "bb0813",
    confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
  });

  const bugIssueJson = JSON.stringify({
    contractVersion: "issue-analysis/v1",
    category: "bug",
    summary: "Crash on startup.",
    severity: "S0",
    priority: "P0",
    quality: "complete",
    evidence: [{ kind: "reproduction_steps", excerpt: reproStepsExcerpt }],
    missingInformation: ["OS version"],
    suggestedLabels: ["bug"],
    suggestedActions: ["reproduce on a clean checkout"],
    confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
  });

  const featureContext: IssueContext = {
    ...context,
    issue: { ...context.issue, title: "建议新增功能", labels: [] },
  };

  it("bug 组：该类别 Issue 用 bug 组开关过滤结果", async () => {
    const { adapter } = scriptedAdapter("provider-a", [bugIssueJson]);
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        sectionsByCategory: {
          bug: new Set<IssueResultSection>(["summary", "evidence"]),
          feature: new Set<IssueResultSection>(["summary", "proposed_changes"]),
        },
      },
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    // bug 组只开 summary + evidence：其余字段应被清空/移除。
    expect(outcome.analysis.result.missingInformation).toEqual([]);
    expect(outcome.analysis.result.suggestedActions).toEqual([]);
    expect(outcome.analysis.result.evidence).toHaveLength(1);
    expect(outcome.analysis.result.summary).toBe("Crash on startup.");
  });

  it("feature 组：feature 类 Issue 用 feature 组开关过滤结果，并保留建议指派人", async () => {
    const { adapter } = scriptedAdapter("provider-a", [featureIssueJson]);
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        sectionsByCategory: {
          bug: new Set<IssueResultSection>(["summary", "evidence"]),
          feature: new Set<IssueResultSection>([
            "summary",
            "proposed_changes",
            "suggested_assignee",
          ]),
        },
      },
      featureContext,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.proposedChanges).toHaveLength(1);
    expect(outcome.analysis.result.suggestedAssignee).toBe("bb0813");
    expect(outcome.analysis.result.suggestedActions).toEqual([]);
  });

  it("未配置分类组时回落到通用 sections", async () => {
    const { adapter } = scriptedAdapter("provider-a", [bugIssueJson]);
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        sections: new Set<IssueResultSection>([
          "summary",
          "missing_information",
        ]),
        sectionsByCategory: { feature: new Set(["summary"]) },
      },
      context,
    );
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    // bug 组未配置 → 回落通用组：只保留 summary + missing_information，其余清空。
    expect(outcome.analysis.result.missingInformation).toEqual(["OS version"]);
    expect(outcome.analysis.result.evidence).toEqual([]);
  });
});

describe("enhancement source grounding", () => {
  const path = "apps/web/src/theme.ts";
  const excerpt = 'export const currentTheme = "light";';
  const enhancement = {
    ...context,
    issue: {
      ...context.issue,
      title: "增加功能",
      body: "希望支持切换外观",
      labels: ["enhancement"],
    },
  };
  const suggested = [
    { path, locator: "L1", change: "读取用户的外观设置" },
    {
      path: "apps/web/src/not-read.ts",
      locator: "L11",
      change: "在界面增加切换按钮",
    },
  ];
  const result = JSON.stringify({
    ...JSON.parse(validIssueJson),
    category: "feature",
    evidence: [{ kind: "reproduction_steps", excerpt }],
    proposedChanges: suggested,
  });

  it("repairs invalid output with the actual read_file excerpt and audits it as file evidence", async () => {
    const invoke = vi
      .fn<ModelProviderAdapter["invoke"]>()
      .mockResolvedValueOnce({
        content: "",
        usage: { inputTokens: 10, outputTokens: 5 },
        toolCalls: [
          {
            id: "read",
            name: "read_file",
            arguments: JSON.stringify({ path }),
          },
        ],
      })
      .mockResolvedValueOnce({
        content: "{}",
        usage: { inputTokens: 10, outputTokens: 5 },
      })
      .mockResolvedValueOnce({
        content: result,
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    const outcome = await analyzeIssue(
      {
        ...options([{ provider: candidate.provider, invoke }], [candidate]),
        evidenceGrounding: { mode: "enforce" },
        tools: {
          forceToolUse: true,
          context: {
            client: {
              getFileContents: async () => ({
                content: `${excerpt}\nnot included in the excerpt`,
              }),
              listDirectory: async () => [],
            },
            installationId: "42",
            owner: "o",
            name: "r",
            ref: "HEAD",
            maxFileBytes: Buffer.byteLength(excerpt),
          },
        },
      },
      enhancement,
    );

    expect(invoke).toHaveBeenCalledTimes(3);
    const repair = invoke.mock.calls[2]?.[1]?.messages
      .map((message) => message.content)
      .join("\n");
    expect(repair).toContain(`### ${path}\n${excerpt}`);
    expect(repair).not.toContain("not included in the excerpt");
    expect(outcome).toMatchObject({
      outcome: "valid",
      analysis: {
        evidenceAudit: {
          matches: [
            { verified: true, source: { kind: "file", key: path, line: 1 } },
          ],
        },
        result: {
          proposedChanges: [
            suggested[0],
            { path: CODE_ACCESS_UNKNOWN_PATH, change: suggested[1]?.change },
          ],
        },
      },
    });
  });

  it("does not treat directory listing as source and visibly degrades without a file locator", async () => {
    const invoke = vi
      .fn<ModelProviderAdapter["invoke"]>()
      .mockResolvedValueOnce({
        content: "",
        usage: { inputTokens: 10, outputTokens: 5 },
        toolCalls: [{ id: "list", name: "list_directory", arguments: "{}" }],
      })
      .mockResolvedValue({
        content: result,
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    const getFileContents = vi.fn(async () => null);
    const outcome = await analyzeIssue(
      {
        ...options([{ provider: candidate.provider, invoke }], [candidate]),
        tools: {
          maxRounds: 3,
          forceToolUse: true,
          context: {
            client: {
              getFileContents,
              listDirectory: async () => [
                { name: "theme.ts", path, type: "file" },
              ],
            },
            installationId: "42",
            owner: "o",
            name: "r",
            ref: "HEAD",
          },
        },
      },
      enhancement,
    );

    expect(invoke).toHaveBeenCalledTimes(3);
    expect(getFileContents).not.toHaveBeenCalled();
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.sourceRead).toBe("unavailable");
    expect(outcome.analysis.result.proposedChanges).toEqual(
      suggested.map(({ change }) => ({
        path: CODE_ACCESS_UNKNOWN_PATH,
        change,
      })),
    );
    expect(buildIssueAnalysisComment(outcome.analysis)).toContain(
      "本次深度分析未读到文件内容",
    );
  });
});

describe("deep issue analysis accounting", () => {
  it("cancels an in-flight repository tool without running more tools or model rounds", async () => {
    const controller = new AbortController();
    const invoke = vi.fn(async () => ({
      content: "",
      usage: { inputTokens: 10, outputTokens: 5 },
      toolCalls: [
        {
          id: "read-1",
          name: "read_file",
          arguments: '{"path":"src/main.ts"}',
        },
        { id: "list-1", name: "list_directory", arguments: "{}" },
      ],
    }));
    const getFileContents = vi.fn(
      async (_input: unknown, signal?: AbortSignal) => {
        expect(signal?.aborted).toBe(false);
        controller.abort();
        expect(signal?.aborted).toBe(true);
        throw new Error("transport canceled");
      },
    );
    const listDirectory = vi.fn();

    await expect(
      analyzeIssue(
        {
          ...options([{ provider: candidate.provider, invoke }], [candidate]),
          signal: controller.signal,
          tools: {
            context: {
              client: { getFileContents, listDirectory },
              installationId: "42",
              owner: "o",
              name: "r",
              ref: "HEAD",
            },
          },
        },
        context,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(getFileContents).toHaveBeenCalledTimes(1);
    expect(listDirectory).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("starts with the tool request and counts every exploration invocation", async () => {
    let calls = 0;
    const adapter: ModelProviderAdapter = {
      provider: candidate.provider,
      invoke: async (_candidate, request) => {
        calls += 1;
        if (calls === 1) {
          expect(request.tools?.length).toBeGreaterThan(0);
          return {
            content: "",
            usage: { inputTokens: 10, outputTokens: 5 },
            toolCalls: [
              { id: "read-1", name: "get_git_info", arguments: "{}" },
            ],
          };
        }
        return {
          content: validIssueJson,
          usage: { inputTokens: 20, outputTokens: 7 },
        };
      },
    };
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        tools: {
          context: {
            client: {} as never,
            installationId: "42",
            owner: "o",
            name: "r",
            ref: "HEAD",
          },
          maxRounds: 3,
        },
      },
      context,
    );
    expect(calls).toBe(2);
    expect(outcome.outcome).toBe("valid");
    expect(outcome.usage).toEqual({ inputTokens: 30, outputTokens: 12 });
    expect(outcome.attempts).toHaveLength(2);
    if (outcome.outcome === "valid") {
      expect(outcome.analysis.triage?.version).toBe("issue-triage/v1");
      // 摘录逐字出现在 Issue 正文里，默认 enforce 下应当被核对通过而不是剔除。
      expect(outcome.analysis.evidenceAudit?.unverifiedCount).toBe(0);
      expect(outcome.analysis.result.evidence).toHaveLength(1);
    }
  });

  it("includes tool calls and the contract repair in a single usage total", async () => {
    let calls = 0;
    const adapter: ModelProviderAdapter = {
      provider: candidate.provider,
      invoke: async () => {
        calls += 1;
        return {
          content:
            calls === 1 ? "" : calls === 2 ? "invalid json" : validIssueJson,
          usage: { inputTokens: 10, outputTokens: 5 },
          ...(calls === 1
            ? {
                toolCalls: [
                  { id: "read-1", name: "get_git_info", arguments: "{}" },
                ],
              }
            : {}),
        };
      },
    };
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        tools: {
          context: {
            client: {} as never,
            installationId: "42",
            owner: "o",
            name: "r",
            ref: "HEAD",
          },
          maxRounds: 3,
        },
      },
      context,
    );
    expect(calls).toBe(3);
    expect(outcome.outcome).toBe("valid");
    expect(outcome.usage).toEqual({ inputTokens: 30, outputTokens: 15 });
    expect(outcome.attempts).toHaveLength(3);
  });
});

describe("缺省强制校验证据出处（evidenceGrounding 缺省 enforce）", () => {
  function payloadWith(evidence: readonly { kind: string; excerpt: string }[]) {
    return JSON.stringify({
      contractVersion: "issue-analysis/v1",
      category: "bug",
      summary: "启动即崩溃。",
      severity: "S1",
      priority: "P1",
      quality: "complete",
      evidence,
      missingInformation: [],
      suggestedLabels: [],
      suggestedActions: [],
      confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
    });
  }

  it("调用方没传 enforce 时，编造的引用仍会让高等级降级", async () => {
    const { adapter } = scriptedAdapter("provider-a", [
      payloadWith([
        { kind: "logs", excerpt: "FATAL: kernel panic during boot sequence" },
      ]),
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.evidenceAudit?.unverifiedCount).toBe(1);
    expect(outcome.analysis.result.evidence).toEqual([]);
    expect(outcome.analysis.result.severity).toBe("unknown");
    expect(outcome.analysis.result.priority).toBe("needs_triage");
  });

  it("短于 12 个字符的引用无法核对，同样不支撑高等级", async () => {
    const { adapter } = scriptedAdapter("provider-a", [
      payloadWith([{ kind: "reproduction_steps", excerpt: "1. a\n2. b" }]),
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.evidenceAudit?.unverifiedCount).toBe(1);
    expect(outcome.analysis.result.severity).toBe("unknown");
  });

  it("逐字出现在正文里的引用会被保留，等级不受影响", async () => {
    const { adapter } = scriptedAdapter("provider-a", [
      payloadWith([{ kind: "reproduction_steps", excerpt: reproStepsExcerpt }]),
    ]);
    const outcome = await analyzeIssue(
      options([adapter], [candidate]),
      context,
    );

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.evidenceAudit?.unverifiedCount).toBe(0);
    expect(outcome.analysis.result.severity).toBe("S1");
    expect(outcome.analysis.result.priority).toBe("P1");
  });
});

describe("proposedChanges 的 locator 校对", () => {
  const filePath = "src/config.ts";
  const fileContent = [
    "export const port = 8080;",
    "export function readConfig() {",
    "  return { port };",
    "}",
  ].join("\n");

  async function analyzeWithLocator(locator: string) {
    const payload = JSON.stringify({
      contractVersion: "issue-analysis/v1",
      category: "bug",
      summary: "端口读取失败。",
      severity: "S2",
      priority: "P2",
      quality: "actionable",
      proposedChanges: [{ path: filePath, locator, change: "修正端口读取" }],
      evidence: [],
      missingInformation: [],
      suggestedLabels: [],
      suggestedActions: [],
      confidence: { severity: 0.6, rootCause: 0.5, suggestion: 0.5 },
    });
    const invoke = vi
      .fn<ModelProviderAdapter["invoke"]>()
      .mockResolvedValueOnce({
        content: "",
        usage: { inputTokens: 10, outputTokens: 5 },
        toolCalls: [
          {
            id: "read",
            name: "read_file",
            arguments: JSON.stringify({ path: filePath }),
          },
        ],
      })
      .mockResolvedValueOnce({
        content: payload,
        usage: { inputTokens: 10, outputTokens: 5 },
      });
    return analyzeIssue(
      {
        ...options([{ provider: candidate.provider, invoke }], [candidate]),
        tools: {
          context: {
            client: {
              getFileContents: async () => ({ content: fileContent }),
              listDirectory: async () => [],
            },
            installationId: "42",
            owner: "o",
            name: "r",
            ref: "HEAD",
          },
        },
      },
      context,
    );
  }

  it("行号在文件范围内时保留定位", async () => {
    const outcome = await analyzeWithLocator("L2");
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.proposedChanges).toEqual([
      { path: filePath, locator: "L2", change: "修正端口读取" },
    ]);
  });

  it("行号越界时剥离定位但保留文件与建议", async () => {
    const outcome = await analyzeWithLocator("L99");
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.proposedChanges).toEqual([
      { path: filePath, change: "修正端口读取" },
    ]);
    expect(
      outcome.analysis.adjustments.some(
        (entry) => entry.field === "proposedChanges",
      ),
    ).toBe(true);
  });

  it("符号确实在源码里时保留定位", async () => {
    const outcome = await analyzeWithLocator("readConfig");
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.proposedChanges?.[0]?.locator).toBe(
      "readConfig",
    );
  });

  it("符号不在源码里时剥离定位", async () => {
    const outcome = await analyzeWithLocator("writeConfig");
    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    expect(outcome.analysis.result.proposedChanges).toEqual([
      { path: filePath, change: "修正端口读取" },
    ]);
  });
});

describe("prompt 阶段区块取并集（分类组猜错不再藏字段）", () => {
  const bugPayload = JSON.stringify({
    contractVersion: "issue-analysis/v1",
    category: "bug",
    summary: "Crash on startup.",
    severity: "S2",
    priority: "P2",
    quality: "actionable",
    proposedChanges: [{ path: "src/theme.ts", change: "add toggle" }],
    evidence: [{ kind: "reproduction_steps", excerpt: reproStepsExcerpt }],
    suggestedLabels: ["bug"],
    suggestedActions: ["reproduce on a clean checkout"],
    confidence: { severity: 0.9, rootCause: 0.8, suggestion: 0.7 },
  });

  it("分类组之外的区块不会在系统提示词里被禁掉，但后置过滤仍生效", async () => {
    let systemPrompt = "";
    const adapter: ModelProviderAdapter = {
      provider: candidate.provider,
      invoke: async (_candidate, request) => {
        systemPrompt =
          request.messages.find((message) => message.role === "system")
            ?.content ?? "";
        return {
          content: bugPayload,
          usage: { inputTokens: 10, outputTokens: 5 },
        };
      },
    };
    const outcome = await analyzeIssue(
      {
        ...options([adapter], [candidate]),
        sectionsByCategory: {
          bug: new Set<IssueResultSection>(["summary", "evidence"]),
          feature: new Set<IssueResultSection>(["summary", "proposed_changes"]),
        },
      },
      context,
    );

    const disabled = /一律不要输出：([^。]*)/u.exec(systemPrompt)?.[1] ?? "";
    // 先确认确实拿到了「已关闭区块」清单，否则下面的断言会空转。
    expect(disabled).toContain("missing_information");
    // bug 组没开 proposed_changes，但 feature 组开了：prompt 阶段不能禁掉它。
    expect(disabled).not.toContain("proposed_changes");
    expect(disabled).not.toContain("evidence");

    expect(outcome.outcome).toBe("valid");
    if (outcome.outcome !== "valid") return;
    // 后置仍按真实 category 裁剪：bug 组未开 proposed_changes。
    expect(outcome.analysis.result.proposedChanges).toEqual([]);
  });
});
