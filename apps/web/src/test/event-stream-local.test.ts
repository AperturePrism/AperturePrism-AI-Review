import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEventStream } from "../hooks/useSse";

const row = (id: string, createdAt: string) => ({
  id,
  taskId: `task-${id}`,
  eventType: "task.completed",
  data: { id },
  createdAt,
});

/** 轮询只用到 ok/status/json，避免依赖 jsdom 之外的 Response 实现。 */
function response(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("本地模式事件流轮询", () => {
  it("本地模式不建 EventSource，改用 /events/poll 并把状态置为 online", async () => {
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit): Promise<Response> =>
        response({
          events: [row("1", "2026-12-18T10:00:00.000Z")],
          nextCursor: "c1",
          hasMore: false,
        }),
    );
    const EventSourceMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", EventSourceMock);

    const { result } = renderHook(() =>
      useEventStream("/events?token=local", true),
    );

    await waitFor(() => expect(result.current.status).toBe("online"));
    expect(EventSourceMock).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/events/poll?limit=100");
    expect(result.current.events).toHaveLength(1);
    expect(result.current.events[0]?.type).toBe("task");
    expect(result.current.events[0]?.data).toMatchObject({
      taskId: "task-1",
      eventType: "task.completed",
      createdAt: "2026-12-18T10:00:00.000Z",
    });
  });

  it("后续轮询携带上一页游标，避免重复拉取", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit): Promise<Response> =>
        response({ events: [], nextCursor: "c1", hasMore: false }),
    );
    vi.stubGlobal("fetch", fetchMock);

    renderHook(() => useEventStream("/events?token=local", true));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/events/poll?limit=100");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe(
      "/events/poll?limit=100&cursor=c1",
    );
  });

  it("轮询失败时状态为 offline，随后恢复为 online", async () => {
    let fail = true;
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit): Promise<Response> =>
        fail
          ? response({ reason: "boom" }, false)
          : response({ events: [], nextCursor: "c1", hasMore: false }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const { result } = renderHook(() =>
      useEventStream("/events?token=local", true),
    );
    await waitFor(() => expect(result.current.status).toBe("offline"));

    fail = false;
    // 重试间隔 3s，给足等待时间。
    await waitFor(() => expect(result.current.status).toBe("online"), {
      timeout: 6_000,
    });
  }, 10_000);

  it("服务器模式仍使用 SSE，不发起轮询", () => {
    const fetchMock = vi.fn();
    const EventSourceMock = vi.fn().mockImplementation(() => ({
      close: vi.fn(),
      addEventListener: vi.fn(),
    }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("EventSource", EventSourceMock);

    const { result } = renderHook(() =>
      useEventStream("/events?token=remote", false),
    );

    expect(EventSourceMock).toHaveBeenCalledWith("/events?token=remote");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe("connecting");
  });
});
