import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api-base", () => ({
  hasApiBase: vi.fn(() => false),
  isAndroidApp: vi.fn(() => true),
  normalizeServerBase: vi.fn((raw: string) => raw.trim()),
  setServerBase: vi.fn(() => true),
  startLocalRuntime: vi.fn(),
}));

import { ServerSetup } from "../pages/ServerSetup";
import { isAndroidApp, startLocalRuntime } from "../lib/api-base";

const start = vi.mocked(startLocalRuntime);
const android = vi.mocked(isAndroidApp);

beforeEach(() => {
  vi.clearAllMocks();
  android.mockReturnValue(true);
});

describe("ServerSetup 跳过服务器", () => {
  it("Android 版在「保存并继续」下方提供跳过，启用本机服务后直接进入", async () => {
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

  it("本机服务启动失败时留在页面并给出可读错误", async () => {
    start.mockResolvedValue(false);
    const onSaved = vi.fn();
    render(<ServerSetup onSaved={onSaved} />);

    fireEvent.click(screen.getByRole("button", { name: "跳过（无需服务器，使用本机服务）" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("无法跳过");
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("非 Android 版没有内嵌服务，不显示跳过按钮", () => {
    android.mockReturnValue(false);
    render(<ServerSetup />);
    expect(screen.queryByRole("button", { name: /跳过/ })).toBeNull();
  });
});
