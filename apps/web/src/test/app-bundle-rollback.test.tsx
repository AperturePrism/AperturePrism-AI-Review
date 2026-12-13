import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api/app-update", () => ({
  listAppBundles: vi.fn(),
  rollbackAppBundle: vi.fn(),
}));
vi.mock("../components/Toast", () => ({ useToast: () => ({ success: vi.fn(), error: vi.fn(), info: vi.fn() }) }));

import { AppBundleRollback } from "../components/AppBundleRollback";
import * as api from "../lib/api/app-update";

const list = vi.mocked(api.listAppBundles);
const rollback = vi.mocked(api.rollbackAppBundle);

const bundles = [
  { version: "1.3.0", status: "compatible" as const, current: true, missingMigrations: [] },
  { version: "1.2.0", status: "compatible" as const, current: false, missingMigrations: [] },
  { version: "1.1.0", status: "breaking" as const, current: false, missingMigrations: ["0002_x.sql"] },
];

async function mount() {
  await act(async () => {
    render(<AppBundleRollback />);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  list.mockResolvedValue({ currentVersion: "1.3.0", shellVersion: "1.3.0", bundles });
  rollback.mockResolvedValue(undefined);
});
afterEach(cleanup);

describe("AppBundleRollback", () => {
  it("offers compatible versions and explains the ones that need a backup restore", async () => {
    await mount();
    expect(screen.getByText("1.2.0")).toBeInTheDocument();
    expect(screen.queryByText("1.3.0")).toBeNull();
    expect(screen.getByRole("note").textContent).toContain("1.1.0");
    expect(screen.getByRole("note").textContent).toContain("本地备份");
  });

  it("shows why an archived version cannot be used", async () => {
    list.mockResolvedValue({
      currentVersion: "1.3.0",
      shellVersion: "1.3.0",
      bundles: [...bundles, { version: "1.0.0", status: "hash_mismatch", current: false, missingMigrations: [] }],
    });
    await mount();
    expect(screen.getByText("1.0.0")).toBeInTheDocument();
    expect(screen.getByText("存档已损坏，不能使用")).toBeInTheDocument();
  });

  it("needs a second click before rolling back", async () => {
    await mount();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "回退到此版本" }));
    });
    expect(rollback).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "确认回退" }));
    });
    expect(rollback).toHaveBeenCalledWith("1.2.0");
  });

  it("renders nothing when there is no archived version", async () => {
    list.mockResolvedValue({ currentVersion: "1.3.0", shellVersion: "1.3.0", bundles: [bundles[0]!] });
    await mount();
    expect(screen.queryByText("回退到旧版本")).toBeNull();
  });
});
