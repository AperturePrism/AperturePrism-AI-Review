import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api-base", () => ({
  getLocalApiBase: vi.fn(() => "http://127.0.0.1:37901"),
  isAndroidApp: vi.fn(() => true),
  isTauri: vi.fn(() => true),
}));
vi.mock("../lib/api/app-update", () => ({
  checkManifestUpdate: vi.fn(),
  installManifestUpdate: vi.fn(),
}));

import { StartupUpdateGate } from "../components/StartupUpdateGate";
import { getLocalApiBase, isAndroidApp, isTauri } from "../lib/api-base";
import { checkManifestUpdate, installManifestUpdate } from "../lib/api/app-update";

const android = vi.mocked(isAndroidApp);
const tauri = vi.mocked(isTauri);
const localBase = vi.mocked(getLocalApiBase);
const check = vi.mocked(checkManifestUpdate);
const install = vi.mocked(installManifestUpdate);

function manifest(version: string, notes = "") {
  return {
    version,
    channel: "stable",
    commit: "abc1234",
    notes,
    apk: { name: "app-arm64-debug.apk", size: 1024, url: "https://github.com/x/app.apk", sha256: "a".repeat(64) },
  };
}

async function mount() {
  let view!: ReturnType<typeof render>;
  await act(async () => {
    view = render(
      <StartupUpdateGate>
        <div>应用内容</div>
      </StartupUpdateGate>,
    );
  });
  return view;
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  android.mockReturnValue(true);
  tauri.mockReturnValue(true);
  localBase.mockReturnValue("http://127.0.0.1:37901");
  check.mockResolvedValue({ current: "1.3.0-beta.12", latest: null, updateAvailable: false });
});

afterEach(() => {
  cleanup();
});

describe("StartupUpdateGate", () => {
  it("网页版直接渲染内容，不检查更新", async () => {
    tauri.mockReturnValue(false);
    await mount();
    expect(screen.getByText("应用内容")).toBeInTheDocument();
    expect(check).not.toHaveBeenCalled();
  });

  it("内嵌服务未启动时直接进入应用（没有下载通道）", async () => {
    localBase.mockReturnValue("");
    await mount();
    expect(screen.getByText("应用内容")).toBeInTheDocument();
    expect(check).not.toHaveBeenCalled();
  });

  it("有新版时先询问，再按用户选择安装", async () => {
    check.mockResolvedValue({ current: "1.3.0-beta.12", latest: manifest("1.4.0", "修复若干问题"), updateAvailable: true });
    install.mockResolvedValue();
    await mount();

    expect(screen.queryByText("应用内容")).toBeNull();
    expect(screen.getByText(/发现新版本/)).toHaveTextContent("1.4.0");
    expect(screen.getByText("查看更新内容")).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "立即更新" }));
    });
    expect(install).toHaveBeenCalledWith("1.4.0", expect.any(Function));
    expect(screen.getByText(/已打开系统安装界面/)).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "稍后再说" }));
    });
    expect(screen.getByText("应用内容")).toBeInTheDocument();
  });

  it("「跳过此版本」只记录当前版本并进入应用", async () => {
    check.mockResolvedValue({ current: "1.3.0-beta.12", latest: manifest("1.4.0"), updateAvailable: true });
    await mount();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "跳过此版本" }));
    });
    expect(localStorage.getItem("apertureprism.updateSkippedVersion")).toBe("1.4.0");
    expect(screen.getByText("应用内容")).toBeInTheDocument();
  });

  it("已跳过该版本时直接进入应用", async () => {
    localStorage.setItem("apertureprism.updateSkippedVersion", "1.4.0");
    check.mockResolvedValue({ current: "1.3.0-beta.12", latest: manifest("1.4.0"), updateAvailable: true });
    await mount();
    expect(screen.getByText("应用内容")).toBeInTheDocument();
  });

  it("检查失败不阻塞启动", async () => {
    check.mockRejectedValue(new Error("manifest_unreachable"));
    await mount();
    expect(screen.getByText("应用内容")).toBeInTheDocument();
  });

  it("安装失败时保留提示并可继续使用", async () => {
    check.mockResolvedValue({ current: "1.3.0-beta.12", latest: manifest("1.4.0"), updateAvailable: true });
    install.mockRejectedValue(new Error("下载失败，请检查网络后重试"));
    await mount();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "立即更新" }));
    });
    expect(screen.getByRole("alert")).toHaveTextContent("下载失败");
    expect(screen.getByRole("button", { name: "跳过此版本" })).toBeInTheDocument();
  });

  it("检查中允许跳过，不等网络", async () => {
    let resolve!: (value: { current: string; latest: null; updateAvailable: boolean }) => void;
    check.mockReturnValue(new Promise((fulfill) => { resolve = fulfill; }));
    await mount();

    expect(screen.getByText(/正在检查新版本/)).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "跳过检查" }));
    });
    expect(screen.getByText("应用内容")).toBeInTheDocument();
    await act(async () => {
      resolve({ current: "1.3.0-beta.12", latest: null, updateAvailable: false });
    });
    expect(screen.getByText("应用内容")).toBeInTheDocument();
  });
});
