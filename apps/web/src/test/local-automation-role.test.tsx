/**
 * 本地单机模式的角色可见性：非管理员看不到自动化写操作与审批，
 * 工作台进入只读态；导航在本地模式开放自动化与工作台页面。
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api-base", async (original) => {
  const actual = await original<typeof import("../lib/api-base")>();
  return { ...actual, isLocalRuntime: () => true };
});

vi.mock("../lib/api", async (original) => {
  const actual = await original<typeof import("../lib/api")>();
  return {
    ...actual,
    fetchMe: vi.fn(),
    fetchRepositories: vi.fn(async () => ({ items: [] })),
  };
});

vi.mock("../lib/workbench", async (original) => {
  const actual = await original<typeof import("../lib/workbench")>();
  return {
    ...actual,
    workbench: {
      ...actual.workbench,
      list: vi.fn(async () => ({ items: [], total: 0 })),
      summary: vi.fn(),
      gate: vi.fn(),
    },
  };
});

import { fetchMe } from "../lib/api";
import { WorkbenchPage } from "../pages/WorkbenchPage";
import { ApprovalCard } from "../features/automation/approval";
import type {
  Approval,
  AutomationPageContext,
} from "../lib/automation";

const ACCOUNT = {
  login: "member",
  displayName: "成员",
  isAdmin: false,
  isReadOnly: false,
  hasPassword: false,
  authMethod: "bearer" as const,
};

const APPROVAL: Approval = {
  id: "approval-1",
  repository: "octo/demo",
  runId: "run-1",
  stepId: "step-1",
  title: "合并前确认",
  reason: "需要人工确认",
  state: "pending",
  requestedBy: "local",
  decidedBy: null,
  decidedAt: null,
  note: "",
  requireDifferentActor: true,
  createdAt: "2026-12-12T00:00:00.000Z",
};

function approvalContext(
  viewer: AutomationPageContext["viewer"],
): AutomationPageContext {
  return {
    repository: "octo/demo",
    viewer,
    supportedActions: ["finding.transition", "approval.request"],
    onChanged: vi.fn(),
  };
}

beforeEach(() => {
  vi.mocked(fetchMe).mockResolvedValue(ACCOUNT);
});

describe("本地模式角色可见性", () => {
  it("非管理员在审批卡片上看不到可用的通过/拒绝操作", () => {
    render(
      <ApprovalCard
        {...approvalContext({ userId: "member", isAdmin: false, canWrite: false })}
        approval={APPROVAL}
        onSaved={vi.fn()}
      />,
    );
    expect(
      screen.getByText("只有管理员可以作出审批决定。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "同意审批" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "拒绝执行" })).toBeDisabled();
  });

  it("管理员仍能看到审批操作", () => {
    render(
      <ApprovalCard
        {...approvalContext({ userId: "local", isAdmin: true, canWrite: true })}
        approval={APPROVAL}
        onSaved={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "同意审批" })).toBeInTheDocument();
    expect(
      screen.queryByText("只有管理员可以作出审批决定。"),
    ).toBeNull();
  });

  it("本地模式下非管理员的 Workbench 进入只读态", async () => {
    window.location.hash = "#/workbench/findings?repository=octo%2Fdemo";
    const { container } = render(<WorkbenchPage />);
    expect(
      await screen.findByText(
        "当前账号不是管理员：本地单机模式下可以查看工作台记录，写操作与审批已禁用。",
      ),
    ).toBeInTheDocument();
    const fieldset = container.querySelector("fieldset.wb-readonly");
    expect(fieldset).not.toBeNull();
    expect((fieldset as HTMLFieldSetElement).disabled).toBe(true);
  });

  it("本地模式下管理员没有只读限制", async () => {
    vi.mocked(fetchMe).mockResolvedValue({
      ...ACCOUNT,
      login: "local",
      isAdmin: true,
    });
    window.location.hash = "#/workbench/findings?repository=octo%2Fdemo";
    const { container } = render(<WorkbenchPage />);
    await screen.findByText("审查发现");
    expect(container.querySelector("fieldset.wb-readonly")).toBeNull();
  });
});
