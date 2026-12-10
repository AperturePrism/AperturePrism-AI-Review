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
      "/backup",
      "/memory",
      "/users",
      "/audit",
      "/label-rules",
      "/repo-rules",
      "/update",
      "/metrics",
      "/alerts",
      "/index",
      "/vector",
      "/exports",
    ]) {
      expect(paths).not.toContain(hidden);
    }
    expect(paths).toContain("/local-settings");
    expect(paths).toContain("/analysis");
    expect(paths).toContain("/bot");
  });

  it("服务器模式隐藏本地专属设置页，其余导航保持不变", () => {
    const paths = navForMode(false).flatMap((group) =>
      group.items.map((item) => item.path),
    );
    const serverNavPaths = NAV.flatMap((group) =>
      group.items.map((item) => item.path),
    ).filter((path) => path !== "/local-settings");
    expect(paths.sort()).toEqual(serverNavPaths.sort());
    expect(paths).not.toContain("/local-settings");
  });

  it("任务详情等子路由仍属于本地能力", () => {
    expect(isLocalModePath("/tasks/abc")).toBe(true);
    expect(isLocalModePath("/tasks")).toBe(true);
    expect(isLocalModePath("/analysis")).toBe(true);
    expect(isLocalModePath("/config")).toBe(false);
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
