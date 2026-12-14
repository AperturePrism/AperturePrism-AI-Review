import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api", () => ({
  applyUpdate: vi.fn(),
  fetchUpdateProgress: vi.fn(),
  fetchUpdateStatus: vi.fn(),
  fetchRollbackPlan: vi.fn(),
  rollbackUpdate: vi.fn(),
}));
vi.mock("../components/Toast", () => ({ useToast: () => toast }));

import { UpdatePanel } from "../components/UpdatePanel";
import * as api from "../lib/api";
import type {
  RollbackPlan,
  RollbackPlanState,
  UpdateHistoryEntry,
  UpdateStatus,
} from "../lib/api";

const toast = { success: vi.fn(), error: vi.fn(), info: vi.fn() };
const fetchProgress = vi.mocked(api.fetchUpdateProgress);
const fetchStatus = vi.mocked(api.fetchUpdateStatus);
const fetchRollbackPlan = vi.mocked(api.fetchRollbackPlan);
const rollbackUpdate = vi.mocked(api.rollbackUpdate);
const previous = "1.2.15";
const now = new Date("2026-12-12T08:00:00Z");

function status(): UpdateStatus {
  return {
    current: { version: "1.2.17", composeProject: "test" },
    latest: { version: "v1.2.17", tags: ["v1.2.17"], digest: "sha256:x", source: "ghcr.io", stale: false },
    updateAvailable: false,
    updateChannel: "latest",
    inProgress: false,
  };
}

const history: UpdateHistoryEntry[] = [
  {
    at: now.toISOString(),
    from: previous,
    to: "1.2.17",
    ok: true,
    id: "attempt-1",
    status: "success",
  },
];

function plan(
  mode: "compatible" | "restore",
  allowed: boolean,
  reason: string,
  options: { dataLoss?: boolean; warnings?: string[]; blocking?: string[] } = {},
): RollbackPlan {
  return {
    mode,
    allowed,
    reason,
    steps: [],
    dataLoss: options.dataLoss ?? false,
    warnings: options.warnings ?? [],
    targetTag: previous,
    backupFile: mode === "restore" ? "/app/backups/last.sql" : null,
    blockingMigrations: options.blocking ?? [],
    currentMigrations: ["0024_b"],
    targetMigrations: ["0023_a"],
  };
}

function planState(
  compatible: RollbackPlan,
  restore: RollbackPlan,
): RollbackPlanState {
  return {
    currentVersion: "1.2.17",
    schemaVersion: "abc123",
    appliedMigrations: ["0024_b"],
    target: previous,
    backupFile: "/app/backups/last.sql",
    backupAt: now.toISOString(),
    plans: { compatible, restore },
  };
}

const blocked = () =>
  planState(
    plan("compatible", false, "schema_incompatible", {
      warnings: ["当前数据库已应用 0024_b，旧镜像未声明"],
      blocking: ["0024_b"],
    }),
    plan("restore", true, "backup_restore", { dataLoss: true, warnings: ["会丢失备份后的新数据"] }),
  );

const allowed = () =>
  planState(
    plan("compatible", true, "schema_compatible", { warnings: ["数据库保留，新数据不丢"] }),
    plan("restore", true, "backup_restore", { dataLoss: true, warnings: ["会丢失备份后的新数据"] }),
  );

const noBackup = () =>
  planState(
    plan("compatible", true, "schema_compatible"),
    plan("restore", false, "backup_missing", { warnings: ["没有可用的备份文件"] }),
  );

function stream(events: string[]): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream({
    pull(controller) {
      if (index < events.length) controller.enqueue(new TextEncoder().encode(events[index++]));
      else controller.close();
    },
  });
}

const event = (name: string, data: Record<string, unknown>) =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

async function mount() {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(<UpdatePanel />);
  });
  return view;
}

const button = (name: RegExp | string) => screen.getByRole("button", { name });
const confirmButton = () => screen.getByTestId("rollback-confirm");

beforeEach(() => {
  localStorage.clear();
  vi.useFakeTimers();
  vi.setSystemTime(now);
  vi.clearAllMocks();
  fetchStatus.mockResolvedValue(status());
  fetchProgress.mockResolvedValue({
    items: history,
    currentVersion: "1.2.17",
    inProgress: false,
  });
  fetchRollbackPlan.mockResolvedValue(blocked());
  rollbackUpdate.mockImplementation(async () =>
    stream([
      event("plan", { allowed: true, mode: "compatible" }),
      event("log", { level: "info", message: "数据库保留：" }),
      event("done", { ok: true, previous, applied: previous, mode: "compatible", dataLoss: false }),
    ]),
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("failed update that needs a decision", () => {
  it("shows a notice with a restore entry that still goes through confirmation", async () => {
    fetchProgress.mockResolvedValue({
      items: [{ at: now.toISOString(), from: previous, to: "1.2.17", ok: false, id: "a-2", status: "failed", reason: "auto_rollback_refused" }],
      currentVersion: "1.2.17",
      inProgress: false,
    });
    await mount();
    expect(screen.getByTestId("update-needs-decision").textContent).toContain("半更新状态");
    expect(rollbackUpdate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId("needs-decision-restore"));
    });
    expect(screen.getByTestId("rollback-confirm")).toBeInTheDocument();
    expect(rollbackUpdate).not.toHaveBeenCalled();
  });

  it("stays hidden after a normal success", async () => {
    await mount();
    expect(screen.queryByTestId("update-needs-decision")).toBeNull();
  });
});

describe("rollback entry points", () => {
  it("disables the compatible rollback and shows why when the schema is incompatible", async () => {
    await mount();
    const compatible = button("兼容回滚（保留新数据）");
    expect(compatible).toBeDisabled();
    expect(screen.getByTestId("rollback-compatible-reason").textContent).toContain(
      "当前数据库已应用 0024_b",
    );
    expect(screen.getByTestId("rollback-compatible-reason").textContent).toContain("0024_b");
    expect(button("恢复备份（会丢新数据）")).toBeEnabled();
  });

  it("keeps the restore button disabled without a backup", async () => {
    fetchRollbackPlan.mockResolvedValue(noBackup());
    await mount();
    expect(button("恢复备份（会丢新数据）")).toBeDisabled();
    expect(screen.getByTestId("rollback-restore-reason").textContent).toContain("没有可用的备份文件");
  });

  it("performs a compatible rollback only after confirmation and never restores the database", async () => {
    fetchRollbackPlan.mockResolvedValue(allowed());
    await mount();
    expect(rollbackUpdate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button("兼容回滚（保留新数据）"));
    });
    expect(button("确认兼容回滚")).toBeInTheDocument();
    expect(screen.getByRole("alertdialog").textContent).toContain("新数据不丢");
    expect(rollbackUpdate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    // 兼容回滚不带备份：只切镜像。
    expect(rollbackUpdate).toHaveBeenCalledWith("compatible", previous, expect.any(AbortSignal));
    expect(screen.getByText(/已切回 1\.2\.15，数据库保留/)).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("已切回旧版本（数据库保留）");
  });

  it("requires a second confirmation before restoring a backup and warns about data loss", async () => {
    fetchRollbackPlan.mockResolvedValue(allowed());
    rollbackUpdate.mockImplementation(async () =>
      stream([
        event("plan", { allowed: true, mode: "restore", dataLoss: true }),
        event("done", { ok: true, previous, applied: previous, mode: "restore", dataLoss: true }),
      ]),
    );
    await mount();
    await act(async () => {
      fireEvent.click(button("恢复备份（会丢新数据）"));
    });
    const dialog = screen.getByRole("alertdialog");
    expect(dialog.textContent).toContain("/app/backups/last.sql");
    expect(dialog.textContent).toContain("会全部丢失");
    expect(rollbackUpdate).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(button("确认恢复备份（会丢新数据）"));
    });
    expect(rollbackUpdate).toHaveBeenCalledWith("restore", previous, expect.any(AbortSignal));
    expect(screen.getByText(/备份之后新增的数据已丢失/)).toBeInTheDocument();
  });

  it("cancels the pending confirmation without calling the API", async () => {
    fetchRollbackPlan.mockResolvedValue(allowed());
    await mount();
    await act(async () => {
      fireEvent.click(button("兼容回滚（保留新数据）"));
    });
    await act(async () => {
      fireEvent.click(button("取消"));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(rollbackUpdate).not.toHaveBeenCalled();
  });

  it("reports a refused rollback returned by the API", async () => {
    fetchRollbackPlan.mockResolvedValue(allowed());
    rollbackUpdate.mockRejectedValue(new Error("回滚被拒绝：schema_incompatible"));
    await mount();
    await act(async () => {
      fireEvent.click(button("兼容回滚（保留新数据）"));
    });
    await act(async () => {
      fireEvent.click(confirmButton());
    });
    expect(toast.error).toHaveBeenCalledWith("回滚被拒绝：schema_incompatible");
    expect(screen.getByText(/回滚被拒绝：schema_incompatible/)).toBeInTheDocument();
  });
});
