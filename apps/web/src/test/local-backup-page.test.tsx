/**
 * 本地备份页：列表、创建、删除、导入（重启生效）与管理员限制。
 */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "../components/Toast";
import { bumpCache } from "../lib/api";
import { initLocalApiBase } from "../lib/api-base";
import { LocalBackupPage } from "../pages/LocalBackupPage";

const fetchMock = vi.fn<typeof fetch>();
const META_A = {
  name: "2026-12-01T00-00-00-000Z.db",
  size: 4096,
  createdAt: "2026-12-01T00:00:00.000Z",
};
const META_B = {
  name: "2026-12-02T00-00-00-000Z.db",
  size: 8192,
  createdAt: "2026-12-02T00:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

type Calls = { created: number; deleted: string[]; imported: boolean };

function installFetch(
  initial: unknown[],
  options: { isAdmin?: boolean } = {},
): Calls {
  const calls: Calls = { created: 0, deleted: [], imported: false };
  let list = [...initial];
  fetchMock.mockImplementation(async (input, init) => {
    const path = String(input);
    const method = init?.method ?? "GET";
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
    if (path === "/backup" && method === "GET") return json({ items: list });
    if (path === "/backup" && method === "POST") {
      calls.created += 1;
      list = [META_B, ...list];
      return json({ status: "ok", backup: META_B });
    }
    if (path.startsWith("/backup/") && method === "DELETE") {
      const name = decodeURIComponent(path.slice("/backup/".length));
      calls.deleted.push(name);
      list = list.filter((item) => (item as typeof META_A).name !== name);
      return json({ name, deleted: true });
    }
    if (path === "/backup/import") {
      calls.imported = true;
      return json({
        status: "ok",
        needRestart: true,
        size: 16,
        previousBackup: META_A,
      });
    }
    throw new Error(`unexpected request: ${method} ${path}`);
  });
  return calls;
}

beforeEach(async () => {
  localStorage.clear();
  bumpCache();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn(() => "blob:mock"),
    revokeObjectURL: vi.fn(),
  }));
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

function renderPage() {
  render(
    <ToastProvider>
      <LocalBackupPage />
    </ToastProvider>,
  );
}

describe("LocalBackupPage", () => {
  it("lists snapshots and creates a new one", async () => {
    const calls = installFetch([META_A]);
    renderPage();

    expect(await screen.findByText(META_A.name)).toBeInTheDocument();
    expect(screen.getByText("4.0 KB")).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "立即备份" }));
    await waitFor(() => expect(calls.created).toBe(1));
    expect(await screen.findByText(META_B.name)).toBeInTheDocument();
  });

  it("deletes a snapshot after confirmation", async () => {
    const calls = installFetch([META_A, META_B]);
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    renderPage();

    await screen.findByText(META_A.name);
    await userEvent.click(
      screen.getByLabelText(`删除备份 ${META_A.name}`),
    );
    await waitFor(() => expect(calls.deleted).toEqual([META_A.name]));
    // 用行内的删除按钮判断：提示条里也包含文件名，不能只按文本断言。
    await waitFor(() =>
      expect(
        screen.queryByLabelText(`删除备份 ${META_A.name}`),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.getByLabelText(`删除备份 ${META_B.name}`),
    ).toBeInTheDocument();
    confirm.mockRestore();
  });

  it("imports a database file and asks for a restart", async () => {
    const calls = installFetch([META_A]);
    renderPage();
    await screen.findByText(META_A.name);

    const file = new File([new Uint8Array(16)], "app.db", {
      type: "application/octet-stream",
    });
    await userEvent.upload(screen.getByLabelText("选择备份文件"), file);

    await waitFor(() => expect(calls.imported).toBe(true));
    expect(await screen.findByText("需要重启")).toBeInTheDocument();
  });

  it("hides backups from non-admins and never requests the list", async () => {
    installFetch([META_A], { isAdmin: false });
    renderPage();

    expect(
      await screen.findByText("备份包含账号与审计数据，仅管理员可以查看、下载和管理。"),
    ).toBeInTheDocument();
    expect(screen.queryByText(META_A.name)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "立即备份" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "导入备份" })).toBeDisabled();
    expect(
      fetchMock.mock.calls.some(([input]) => String(input).startsWith("/backup")),
    ).toBe(false);
  });
});
