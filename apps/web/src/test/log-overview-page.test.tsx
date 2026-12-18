/**
 * 日志总览在本地单机模式下不能依赖 /config 与 /summary：
 * 这两个接口只有服务器模式实现（见 docs/LOCAL_MODE.md），本地请求会得到
 * 404，页面曾因此把整页日志渲染成「加载失败 not found」。
 */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/api-base", async (original) => {
  const actual = await original<typeof import("../lib/api-base")>();
  return { ...actual, isLocalRuntime: () => true };
});

vi.mock("../lib/api", async (original) => {
  const actual = await original<typeof import("../lib/api")>();
  return {
    ...actual,
    bumpCache: vi.fn(),
    fetchLogHistory: vi.fn(),
    fetchLogs: vi.fn(),
    fetchLogsSince: vi.fn(),
    fetchConfig: vi.fn(),
    fetchSummary: vi.fn(),
  };
});

import {
  fetchConfig,
  fetchLogHistory,
  fetchLogs,
  fetchLogsSince,
  fetchSummary,
} from "../lib/api";
import { LogOverviewPage } from "../pages/LogOverviewPage";

class FakeEventSource {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  close(): void {}
  addEventListener(): void {}
}

class IntersectionObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords() {
    return [];
  }
}

beforeEach(() => {
  vi.stubGlobal("EventSource", FakeEventSource);
  vi.stubGlobal("IntersectionObserver", IntersectionObserverStub);
  localStorage.clear();
  vi.mocked(fetchLogHistory).mockResolvedValue({
    events: [
      {
        taskId: "task-1",
        eventType: "task.completed",
        data: {},
        createdAt: "2026-12-18T10:00:00.000Z",
      },
    ],
    deliveries: [],
  });
  vi.mocked(fetchLogs).mockResolvedValue({ events: [], deliveries: [] });
  vi.mocked(fetchLogsSince).mockResolvedValue({ events: [], deliveries: [] });
});

describe("LogOverviewPage", () => {
  it("本地单机模式不请求服务器专属接口，日志照常展示", async () => {
    render(<LogOverviewPage />);

    expect(await screen.findByText("task.completed")).toBeInTheDocument();
    expect(screen.queryByText("加载失败")).toBeNull();
    expect(fetchConfig).not.toHaveBeenCalled();
    expect(fetchSummary).not.toHaveBeenCalled();
  });
});
