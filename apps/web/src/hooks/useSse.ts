import { useCallback, useEffect, useRef, useState } from "react";
import { authHeaders } from "../lib/auth";

export type SseStatus = "connecting" | "online" | "offline";

export type StreamedEvent = {
  seq: number;
  type: string;
  data: unknown;
};

export type SseState = {
  status: SseStatus;
  /** Highest sequence seen, for reconnect gap detection. */
  lastSeq: number;
  events: StreamedEvent[];
  /** True when a gap was detected in the `id` sequence. */
  hasGap: boolean;
};

const MAX_EVENTS = 50;

/** 本地轮询间隔：内嵌服务没有 SSE，用 `/events/poll` 增量拉取。 */
const POLL_INTERVAL_MS = 3_000;
const POLL_PAGE_LIMIT = 100;
/** 单次轮询最多翻的页数：追赶历史时限制请求量，剩余部分下一轮继续。 */
const POLL_MAX_PAGES = 20;

/**
 * Connects to the API `/events` SSE stream. Auto-reconnects with a short
 * backoff, resumes from the last seen event (`?since=`) so missed events are
 * replayed by the server, dedupes replay/live overlap, and tracks
 * connecting/online/offline so the UI never silently stalls.
 *
 * `enabled=false` 时不建立连接（本地单机模式改用 `useEventPoll`）。
 */
export function useSse(url: string, enabled = true): SseState {
  const [status, setStatus] = useState<SseStatus>("connecting");
  const [lastSeq, setLastSeq] = useState(0);
  const [events, setEvents] = useState<StreamedEvent[]>([]);
  const [hasGap, setHasGap] = useState(false);
  const expectedRef = useRef(0);
  const lastSeenAtRef = useRef<string | null>(null);
  const seenKeysRef = useRef<Set<string>>(new Set());

  const pushEvent = useCallback(
    (type: string, seq: number, data: unknown, options?: { buffer?: boolean }) => {
      // 序号游标只在有数字 id 时推进（seq<=0 表示无 id，不参与缺口检测）。
      if (seq > 0) {
        if (expectedRef.current !== 0 && seq !== expectedRef.current)
          setHasGap(true);
        expectedRef.current = seq + 1;
        setLastSeq(seq);
      }
      // 心跳是保活信号，不进事件环形缓冲，避免挤占 MAX_EVENTS 把任务事件挤出。
      if (options?.buffer === false) return;
      setEvents((prev) => [
        ...prev.slice(-(MAX_EVENTS - 1)),
        { seq, type, data },
      ]);
    },
    [],
  );

  useEffect(() => {
    if (!enabled) return;
    // A different URL (including credentials) owns an independent stream.
    expectedRef.current = 0;
    lastSeenAtRef.current = null;
    seenKeysRef.current.clear();
    setLastSeq(0);
    setEvents([]);
    setHasGap(false);
    let disposed = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let es: EventSource | null = null;

    const connect = () => {
      if (disposed) return;
      setStatus("connecting");
      const since = lastSeenAtRef.current;
      const target = since
        ? `${url}${url.includes("?") ? "&" : "?"}since=${encodeURIComponent(since)}`
        : url;
      const source = new EventSource(target);
      es = source;
      const isCurrent = () => !disposed && es === source;
      source.onopen = () => {
        if (isCurrent()) setStatus("online");
      };
      source.onerror = () => {
        if (!isCurrent()) return;
        setStatus("offline");
        source.close();
        es = null;
        retryTimer = setTimeout(connect, 3_000);
      };
      // The server sends named events: `event: heartbeat` and `event: task`
      // (see serializeSseEvent in packages/event-stream). Named events do NOT
      // fire `onmessage`, so task events must be subscribed explicitly —
      // otherwise the live stream silently drops every task event.
      const ingestFrame = (data: unknown, seq: number) => {
        if (!isCurrent()) return;
        const isTaskFrame =
          data &&
          typeof data === "object" &&
          "taskId" in data &&
          "eventType" in data;
        if (isTaskFrame) {
          // Replay/live overlap can deliver the same row twice; dedupe task
          // events by their stable identity so the UI never double-counts.
          const record = data as {
            taskId: string;
            eventType: string;
            createdAt?: string;
          };
          const key = `${record.taskId}:${record.eventType}:${record.createdAt ?? ""}`;
          if (seenKeysRef.current.has(key)) return;
          seenKeysRef.current.add(key);
          if (seenKeysRef.current.size > 2000) seenKeysRef.current.clear();
          if (record.createdAt) lastSeenAtRef.current = record.createdAt;
          pushEvent("task", seq, data);
        } else {
          pushEvent("message", seq, data);
        }
      };
      source.addEventListener("heartbeat", (raw) => {
        if (!isCurrent()) return;
        const message = raw as MessageEvent<string>;
        // 心跳只推进序号游标（服务端心跳与任务共享同一递增序号），不写入事件缓冲。
        pushEvent("heartbeat", seqOf(message), safeParse(message.data), {
          buffer: false,
        });
      });
      source.addEventListener("task", (raw) => {
        const message = raw as MessageEvent<string>;
        ingestFrame(safeParse(message.data), seqOf(message));
      });
      // 兜底：协议保证帧都带 event（task / heartbeat），此路径仅为防御；
      // 若收到 task 形态的默认帧，走与命名 task 事件相同的去重/游标逻辑。
      source.onmessage = (raw) => {
        const message = raw as MessageEvent<string>;
        ingestFrame(safeParse(message.data), seqOf(message));
      };
    };

    connect();
    return () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      es?.close();
    };
  }, [url, enabled, pushEvent]);

  return { status, lastSeq, events, hasGap };
}

/**
 * 本地单机模式的实时事件：内嵌本地服务只提供 `GET /events/poll` 增量轮询
 * （见 docs/LOCAL_MODE.md），没有 `/events` 长连接。
 *
 * 此前前端在本地模式也开 EventSource，`/events` 恒为 404，顶栏与日志页就
 * 一直停在「已断开」——即使其他接口全部正常。这里提供与 `useSse` 完全
 * 相同的状态形状，让两种运行模式的 UI 行为保持一致。
 */
export function useEventPoll(enabled: boolean): SseState {
  const [status, setStatus] = useState<SseStatus>("connecting");
  const [events, setEvents] = useState<StreamedEvent[]>([]);

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cursor: string | null = null;

    const poll = async (): Promise<void> => {
      // 游标按 (created_at,id) 升序前进：最后一页才是最新事件，
      // 追赶历史时只缓冲最新一页，避免把陈年事件挤进环形缓冲。
      let fresh: StreamedEvent[] = [];
      try {
        for (let page = 0; page < POLL_MAX_PAGES; page += 1) {
          const query = `limit=${POLL_PAGE_LIMIT}${
            cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""
          }`;
          const response = await fetch(`/events/poll?${query}`, {
            headers: { accept: "application/json", ...authHeaders() },
          });
          if (!response.ok)
            throw new Error(`events poll failed with ${response.status}`);
          if (disposed) return;
          const body = (await response.json()) as {
            events?: unknown;
            nextCursor?: unknown;
            hasMore?: unknown;
          };
          const rows = Array.isArray(body.events)
            ? body.events
                .map(toPolledEvent)
                .filter((event): event is StreamedEvent => event !== null)
            : [];
          if (rows.length > 0) fresh = rows;
          const next =
            typeof body.nextCursor === "string" ? body.nextCursor : null;
          if (next) cursor = next;
          if (body.hasMore !== true || !next) break;
        }
        if (disposed) return;
        if (fresh.length > 0)
          setEvents((prev) => [...prev, ...fresh].slice(-MAX_EVENTS));
        setStatus("online");
      } catch {
        if (!disposed) setStatus("offline");
      } finally {
        if (!disposed) timer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };

    void poll();
    return () => {
      disposed = true;
      if (timer) clearTimeout(timer);
    };
  }, [enabled]);

  return { status, lastSeq: 0, events, hasGap: false };
}

/**
 * 事件流入口：服务器模式用 SSE，本地单机模式用 `/events/poll` 轮询。
 * 两个 hook 始终按固定顺序调用，仅由 `localMode` 决定返回哪一个状态。
 */
export function useEventStream(url: string, localMode: boolean): SseState {
  const live = useSse(url, !localMode);
  const polled = useEventPoll(localMode);
  return localMode ? polled : live;
}

/** 轮询行是外部输入：逐字段校验后映射成与 SSE 相同的事件信封。 */
function toPolledEvent(row: unknown): StreamedEvent | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  if (
    typeof record.taskId !== "string" ||
    typeof record.eventType !== "string" ||
    typeof record.createdAt !== "string"
  )
    return null;
  // seq 0 表示没有序号：轮询不参与 SSE 的缺口检测。
  return {
    seq: 0,
    type: "task",
    data: {
      taskId: record.taskId,
      eventType: record.eventType,
      data: record.data,
      createdAt: record.createdAt,
    },
  };
}

function seqOf(message: MessageEvent<string>): number {
  const parsed = Number(message.lastEventId);
  return Number.isFinite(parsed) ? parsed : 0;
}

function safeParse(text: string | null): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
