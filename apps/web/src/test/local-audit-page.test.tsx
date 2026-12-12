/**
 * 本地审计页：列表、筛选、分页与非管理员不可见。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bumpCache } from "../lib/api/http";
import { initLocalApiBase } from "../lib/api-base";
import { LocalAuditPage } from "../pages/LocalAuditPage";

const fetchMock = vi.fn<typeof fetch>();

const ENTRIES = [
  {
    id: "a1",
    actor: "local",
    action: "backup.create",
    target: "2026-12-01T00-00-00-000Z.db",
    detail: { size: 4096, preRestore: false },
    ip: null,
    createdAt: "2026-12-01T00:00:00.000Z",
  },
  {
    id: "a2",
    actor: "local",
    action: "task.create",
    target: "octo/demo#7",
    detail: { taskType: "issue_analysis", outcome: "created" },
    ip: null,
    createdAt: "2026-12-01T00:00:01.000Z",
  },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type Seen = { urls: string[] };

function installFetch(options: { isAdmin?: boolean } = {}): Seen {
  const seen: Seen = { urls: [] };
  fetchMock.mockImplementation(async (input) => {
    const path = String(input);
    if (path === "/auth/me") {
      return json({
        login: "local",
        displayName: "本地用户",
        isAdmin: options.isAdmin ?? true,
        isReadOnly: false,
        hasPassword: false,
        authMethod: "bearer",
      });
    }
    if (path.startsWith("/audit")) {
      seen.urls.push(path);
      const filtered = path.includes("action=task.create")
        ? ENTRIES.filter((item) => item.action === "task.create")
        : ENTRIES;
      return json({ items: filtered, total: filtered.length });
    }
    throw new Error(`unexpected request: ${path}`);
  });
  return seen;
}

beforeEach(async () => {
  localStorage.clear();
  bumpCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {
    invoke: async (command: string) =>
      command === "local_api_token" ? "local-token" : "http://127.0.0.1:39001",
  };
  await initLocalApiBase();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
});

describe("LocalAuditPage", () => {
  it("lists audit entries with actor, target and detail", async () => {
    const seen = installFetch();
    render(<LocalAuditPage />);

    expect(await screen.findByText("backup.create")).toBeInTheDocument();
    expect(screen.getByText("task.create")).toBeInTheDocument();
    expect(screen.getByText("octo/demo#7")).toBeInTheDocument();
    expect(screen.getByText(/taskType=issue_analysis/)).toBeInTheDocument();
    expect(screen.getByText("2 条")).toBeInTheDocument();
    expect(seen.urls[0]).toContain("limit=20");
    expect(seen.urls[0]).toContain("offset=0");
  });

  it("filters by action and sends the filter to the server", async () => {
    const seen = installFetch();
    render(<LocalAuditPage />);
    await screen.findByText("backup.create");

    await userEvent.type(screen.getByLabelText("动作"), "task.create");
    await userEvent.click(screen.getByRole("button", { name: "查询" }));

    await waitFor(() =>
      expect(seen.urls.some((url) => url.includes("action=task.create"))).toBe(
        true,
      ),
    );
    await waitFor(() =>
      expect(screen.queryByText("backup.create")).not.toBeInTheDocument(),
    );
    expect(screen.getByText("task.create")).toBeInTheDocument();
  });

  it("hides the log from non-admins", async () => {
    installFetch({ isAdmin: false });
    render(<LocalAuditPage />);

    expect(await screen.findByText("仅管理员可见")).toBeInTheDocument();
    expect(screen.queryByText("backup.create")).not.toBeInTheDocument();
  });
});
