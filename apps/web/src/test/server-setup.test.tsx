import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api-base", () => ({
  getLastLocalRuntimeError: vi.fn(() => ""),
  hasApiBase: vi.fn(() => false),
  isAndroidApp: vi.fn(() => true),
  normalizeServerBase: vi.fn((raw: string) => raw.trim()),
  setServerBase: vi.fn(() => true),
  startLocalRuntime: vi.fn(),
}));

import { ServerSetup } from "../pages/ServerSetup";
import { getLastLocalRuntimeError, isAndroidApp, startLocalRuntime } from "../lib/api-base";

const start = vi.mocked(startLocalRuntime);
const android = vi.mocked(isAndroidApp);
const lastError = vi.mocked(getLastLocalRuntimeError);

beforeEach(() => {
  vi.clearAllMocks();
  android.mockReturnValue(true);
  lastError.mockReturnValue("");
});

describe("ServerSetup 跳过服务器", () => {
  it("「跳过」始终在「保存并继续」下方，启用本机服务后直接进入", async () => {
    start.mockResolvedValue(true);
    const onSaved = vi.fn();
    render(<ServerSetup onSaved={onSaved} />);

    const save = screen.getByRole("button", { name: "保存并继续" });
    const skip = screen.getByRole("button", { name: "跳过（无需服务器，使用本机服务）" });
    // 跳过按钮在保存按钮之后（「底下加一个跳过」）。
    expect(
      save.compareDocumentPosition(skip) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(skip);
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("非 Android 平台也显示跳过入口（避免页面没有任何出口）", () => {
    android.mockReturnValue(false);
    render(<ServerSetup />);
    expect(
      screen.getByRole("button", { name: "跳过（无需服务器，使用本机服务）" }),
    ).toBeInTheDocument();
  });

  it("Android 本机服务启动失败时留在页面并展示诊断信息", async () => {
    start.mockResolvedValue(false);
    lastError.mockReturnValue(
      "spawn /data/app/x/lib/arm64/libnode.so failed: Permission denied",
    );
    const onSaved = vi.fn();
    render(<ServerSetup onSaved={onSaved} />);

    fireEvent.click(screen.getByRole("button", { name: "跳过（无需服务器，使用本机服务）" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法跳过");
    expect(screen.getByText("查看诊断信息")).toBeInTheDocument();
    expect(screen.getByText(/Permission denied/)).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("非 Android 平台跳过失败时提示该平台没有内置服务", async () => {
    android.mockReturnValue(false);
    start.mockResolvedValue(false);
    render(<ServerSetup />);

    fireEvent.click(screen.getByRole("button", { name: "跳过（无需服务器，使用本机服务）" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("没有内置本地服务");
  });
});
