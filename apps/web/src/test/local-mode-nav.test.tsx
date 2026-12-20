import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import {
  LOCAL_MODE_PATHS,
  NAV,
  isLocalModePath,
  navForMode,
  renderConsolePage,
} from "../lib/navigation";
import type { SseState } from "../hooks/useSse";

const SSE: SseState = {
  status: "online",
  lastSeq: 0,
  events: [],
  hasGap: false,
};

function context(route: string) {
  return { route, sse: SSE };
}

describe("本地模式导航过滤", () => {
  it("只保留本地已实现页面", () => {
    const paths = navForMode(true).flatMap((group) =>
      group.items.map((item) => item.path),
    );
    expect(paths.sort()).toEqual([...LOCAL_MODE_PATHS].sort());
    for (const hidden of [
      "/config",
      "/memory",
      "/label-rules",
      "/users",
      "/update",
      "/index",
      "/vector",
    ]) {
      expect(paths).not.toContain(hidden);
    }
    // 本地新增的数据页在本地模式可用，服务器模式由各自的原页面承担。
    expect(paths).toContain("/backup");
    expect(paths).toContain("/audit");
    expect(paths).toContain("/exports");
    expect(paths).toContain("/local-settings");
    expect(paths).toContain("/analysis");
    expect(paths).toContain("/bot");
    // 与网页端对齐：Agent 能力与运维在本地模式的「数据与运维」中可用。
    expect(paths).toContain("/agent");
    expect(paths).toContain("/ops");
    expect(paths).toContain("/repo-rules");
    expect(paths).toContain("/security");
    // 自动化与工作台在本地模式同样开放（规则/运行/审批/报告/发现）。
    expect(paths).toContain("/automation");
    expect(paths).toContain("/workbench");
  });

  it("本地菜单包含系统分组，本地设置归入系统", () => {
    const groups = navForMode(true);
    const system = groups.find((group) => group.title === "系统");
    expect(system).toBeDefined();
    const paths = system?.items.map((item) => item.path) ?? [];
    expect(paths).toContain("/local-settings");
    expect(paths).not.toContain("/users");
    expect(paths).toContain("/security");
    const data = groups.find((group) => group.title === "数据与运维");
    const dataPaths = data?.items.map((item) => item.path) ?? [];
    expect(dataPaths).toContain("/agent");
    expect(dataPaths).toContain("/ops");
    expect(dataPaths).toContain("/repo-rules");
  });

  it("服务器模式隐藏本地专属设置页，其余导航保持不变", () => {
    const paths = navForMode(false).flatMap((group) =>
      group.items.map((item) => item.path),
    );
    const localOnly = ["/local-settings", "/backup", "/audit", "/exports"];
    const serverNavPaths = NAV.flatMap((group) =>
      group.items.map((item) => item.path),
    ).filter((path) => !localOnly.includes(path));
    expect(paths.sort()).toEqual(serverNavPaths.sort());
    expect(paths).toContain("/users");
    expect(paths).toContain("/repo-rules");
    for (const path of localOnly) expect(paths).not.toContain(path);
  });

  it("任务详情等子路由仍属于本地能力", () => {
    expect(isLocalModePath("/tasks/abc")).toBe(true);
    expect(isLocalModePath("/tasks")).toBe(true);
    expect(isLocalModePath("/analysis")).toBe(true);
    expect(isLocalModePath("/agent")).toBe(true);
    expect(isLocalModePath("/ops")).toBe(true);
    expect(isLocalModePath("/users")).toBe(false);
    expect(isLocalModePath("/repo-rules")).toBe(true);
    expect(isLocalModePath("/security")).toBe(true);
    expect(isLocalModePath("/config")).toBe(false);
    // 自动化/工作台的页签是子路由，本地模式不能落到占位页。
    expect(isLocalModePath("/workbench/findings")).toBe(true);
    expect(isLocalModePath("/automation/approvals")).toBe(true);
  });

  it("直接输入未实现 URL 命中统一占位页", () => {
    render(renderConsolePage("/config", context("/config"), true));
    expect(screen.getByText("该功能仅服务器模式可用")).toBeInTheDocument();
  });

  it("本地根路径给出引导而不是崩溃", () => {
    render(renderConsolePage("/", context("/"), true));
    expect(screen.getByText("本地单机模式")).toBeInTheDocument();
  });
});
