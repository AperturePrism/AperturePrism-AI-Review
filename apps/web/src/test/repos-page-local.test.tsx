import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// 单机模式（APP 内嵌本地服务）：多选审查走逐个入队，而不是持久批次。
vi.mock("../lib/api-base", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api-base")>()),
  isLocalRuntime: () => true,
}));

vi.mock("../lib/api", () => ({
  bumpCache: vi.fn(),
  fetchRepositories: vi.fn(async () => ({ items: [], githubConfigured: true })),
  fetchRepositorySettings: vi.fn(async () => ({ items: [] })),
  fetchRepoSubjects: vi.fn(async () => []),
  fetchAvailableRepositories: vi.fn(async () => []),
  saveRepositorySetting: vi.fn(async () => {}),
  syncRepositories: vi.fn(async () => ({ status: "ok", installations: 0, synced: 0, errors: 0 })),
}));

// 多选面板直接依赖任务接口，单独 mock 这一层才能断言逐个入队。
vi.mock("../lib/api/task", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/api/task")>()),
  triggerManualTask: vi.fn(async () => ({
    status: "ok",
    taskId: "task-1",
    outcome: "created",
  })),
}));

import { ToastProvider } from "../components/Toast";

const { ReposPage } = await import("../pages/ReposPage");
const api = await import("../lib/api");
const taskApi = await import("../lib/api/task");

const REPO = {
  id: "repo-1",
  owner: "acme",
  name: "widget",
  fullName: "acme/widget",
  taskCount: 3,
  resultCount: 5,
  createdAt: "2026-08-24T00:00:00.000Z",
};

function renderPage() {
  return render(
    <ToastProvider>
      <ReposPage />
    </ToastProvider>,
  );
}

describe("已安装仓库页（单机模式多选审查）", () => {
  beforeEach(() => {
    vi.mocked(api.fetchRepositories).mockReset().mockResolvedValue({
      items: [REPO],
      githubConfigured: true,
    });
    vi.mocked(api.fetchAvailableRepositories).mockReset().mockResolvedValue([]);
    vi.mocked(api.fetchRepoSubjects).mockReset().mockResolvedValue([]);
    vi.mocked(taskApi.triggerManualTask).mockReset().mockResolvedValue({
      status: "ok",
      taskId: "task-1",
      outcome: "created",
    });
  });

  it("多选多个 Issue 后一次提交，逐个加入审查队列", async () => {
    vi.mocked(api.fetchRepoSubjects).mockResolvedValue([
      { number: 1, title: "Issue 1" },
      { number: 2, title: "Issue 2" },
    ]);
    const user = userEvent.setup();
    renderPage();
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "审查仓库" }),
      REPO.fullName,
    );
    await screen.findByRole("checkbox", { name: "选择 Issue #1" });
    // 单机模式没有持久批次，不能出现服务器模式的批次面板。
    expect(screen.queryByText("多选批量审查")).toBeNull();

    await user.click(screen.getByRole("button", { name: "选择当前列表" }));
    await user.click(screen.getByRole("button", { name: "审查选中的 2 项" }));

    expect(await screen.findByText(/已加入审查队列：新创建 2 个/)).toBeTruthy();
    expect(taskApi.triggerManualTask).toHaveBeenNthCalledWith(1, {
      type: "issue",
      repositoryFullName: REPO.fullName,
      subjectNumber: 1,
    });
    expect(taskApi.triggerManualTask).toHaveBeenNthCalledWith(2, {
      type: "issue",
      repositoryFullName: REPO.fullName,
      subjectNumber: 2,
    });
  });

  it("部分对象入队失败时保留失败项勾选，便于直接重试", async () => {
    vi.mocked(api.fetchRepoSubjects).mockResolvedValue([
      { number: 7, title: "Issue 7" },
      { number: 8, title: "Issue 8" },
    ]);
    vi.mocked(taskApi.triggerManualTask).mockImplementation(async (input) => {
      if (input.subjectNumber === 8) throw new Error("rate_limited");
      return { status: "ok", taskId: "task-7", outcome: "created" };
    });
    const user = userEvent.setup();
    renderPage();
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "审查仓库" }),
      REPO.fullName,
    );
    await user.click(await screen.findByRole("checkbox", { name: "选择 Issue #7" }));
    await user.click(screen.getByRole("checkbox", { name: "选择 Issue #8" }));
    await user.click(screen.getByRole("button", { name: "审查选中的 2 项" }));

    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("#8"),
    );
    expect(screen.getByRole("checkbox", { name: "选择 Issue #8" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "选择 Issue #7" })).not.toBeChecked();
  });
});
