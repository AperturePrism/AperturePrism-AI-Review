import { ActivityIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/logs", label: "日志总览", group: "home", order: 1, icon: PageIcon, render: () => <LogOverviewPage /> }];

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  bumpCache,
  fetchConfig,
  fetchLogHistory,
  fetchLogs,
  fetchLogsSince,
  fetchSummary,
  type DeliveryEntry,
  type LogEvent,
  type RuntimeConfig,
  type Summary,
} from "../lib/api";
import { useEventStream } from "../hooks/useSse";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { eventsUrl } from "../lib/auth";
import { isLocalRuntime } from "../lib/api-base";
import { navigate } from "../hooks/useHash";
import { Activity, Database, RefreshCw } from "lucide-react";
import { Empty, ErrorPanel, LoadingRows, fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";
import { Segmented } from "../ui/segmented";
import { explainUnknown } from "../lib/errors";

const BOOKMARK_KEY = "ap.logview.bookmark";
const PROBLEM_EVENTS = new Set(["task.failed", "task.retry_scheduled", "task.lease_recovered"]);

const FILTERS = [
  { key: "task", label: "任务事件" },
  { key: "all", label: "含心跳" },
  { key: "problem", label: "失败与重试" },
] as const;

function eventKey(e: LogEvent): string {
  return `${e.createdAt}|${e.taskId}|${e.eventType}`;
}

export function LogOverviewPage() {
  const sse = useEventStream(eventsUrl(), isLocalRuntime());
  const [history, setHistory] = useState<LogEvent[]>([]);
  const [nextOffset, setNextOffset] = useState<number | undefined>(undefined);
  const [deliveries, setDeliveries] = useState<DeliveryEntry[]>([]);
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [filter, setFilter] = useState<string>("task");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [moreError, setMoreError] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [resumed, setResumed] = useState(false);
  const [copied, setCopied] = useState(false);
  const bookmarkRef = useRef<string | null>(
    typeof localStorage === "undefined" ? null : localStorage.getItem(BOOKMARK_KEY),
  );

  const loadInitial = useCallback(() => {
    setLoading(true);
    setError(null);
    // 运行配置与任务统计只进入「复制诊断包」，不是日志本体；
    // 本地单机模式没有实现 /config、/summary（见 docs/LOCAL_MODE.md 的接口表），
    // 请求只会拿到 404「not found」，把整页日志误报成「加载失败」。
    const metadata: Promise<[RuntimeConfig | null, Summary | null]> =
      isLocalRuntime()
        ? Promise.resolve([null, null])
        : Promise.all([fetchConfig(), fetchSummary()]);
    Promise.all([fetchLogHistory(0), fetchLogs(), metadata])
      .then(([page, bundle, [c, s]]) => {
        setHistory(page.events);
        setNextOffset(page.nextOffset);
        setDeliveries(bundle.deliveries);
        setCfg(c);
        setSummary(s);
      })
      // 这是诊断页：静默失败会显示「暂无日志」，反而掩盖了真正的故障。
      .catch((err: unknown) => setError(explainUnknown(err)))
      .finally(() => setLoading(false));
  }, []);

  // Resume from the saved bookmark: fetch events created after it.
  useEffect(() => {
    loadInitial();
    const bookmark = bookmarkRef.current;
    if (bookmark) {
      fetchLogsSince(bookmark)
        .then((inc) => {
          if (inc.events.length > 0) {
            setHistory((prev) => dedupeMerge(prev, inc.events));
            setResumed(true);
          }
        })
        .catch(() => undefined);
    }
  }, [loadInitial]);

  // Convert live task frames (SSE 或本地轮询) into LogEvent rows.
  const liveEvents = useMemo<LogEvent[]>(() => {
    return sse.events
      .filter((e) => e.type === "task")
      .map((e) => {
        const d = (e.data ?? {}) as { taskId?: unknown; eventType?: unknown; data?: unknown; createdAt?: unknown };
        return {
          taskId: typeof d.taskId === "string" ? d.taskId : "",
          eventType: typeof d.eventType === "string" ? d.eventType : "task.event",
          data: d.data,
          createdAt: typeof d.createdAt === "string" ? d.createdAt : new Date().toISOString(),
        } as LogEvent;
      });
  }, [sse.events]);

  // Merge history + live, newest first, deduped.
  const rows = useMemo(() => {
    return dedupeMerge(history, liveEvents).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt),
    );
  }, [history, liveEvents]);

  const visible = useMemo(() => {
    if (filter === "all") return rows;
    if (filter === "problem") return rows.filter((r) => PROBLEM_EVENTS.has(r.eventType));
    return rows.filter((r) => r.eventType !== "task.heartbeat");
  }, [rows, filter]);

  const problems = useMemo(
    () => rows.filter((r) => PROBLEM_EVENTS.has(r.eventType)).slice(0, 30),
    [rows],
  );

  // Persist the newest seen event as the bookmark (breakpoint save).
  useEffect(() => {
    const newest = rows[0];
    if (newest && typeof localStorage !== "undefined") {
      localStorage.setItem(BOOKMARK_KEY, newest.createdAt);
    }
  }, [rows]);

  const loadEarlier = useCallback(() => {
    if (nextOffset === undefined || loadingMore) return;
    setLoadingMore(true);
    setMoreError(null);
    fetchLogHistory(nextOffset)
      .then((page) => {
        setHistory((prev) => dedupeMerge(prev, page.events));
        setNextOffset(page.nextOffset);
      })
      // 翻页失败不该无声无息：否则用户滚到底看不到新内容，也不知道原因。
      .catch((err: unknown) => setMoreError(explainUnknown(err)))
      .finally(() => setLoadingMore(false));
  }, [nextOffset, loadingMore]);

  const hasMore = nextOffset !== undefined;
  const sentinelRef = useInfiniteScroll({
    hasMore,
    loading: loadingMore,
    onLoadMore: loadEarlier,
  });

  const copyDiagnostics = async () => {
    const bundle = buildBundle(rows, deliveries, cfg, summary);
    try {
      await navigator.clipboard.writeText(bundle);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = bundle;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
    }
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="日志总览"
        description="任务事件历史 + 实时推送，支持断点续传与翻阅以往日志"
        actions={
          <>
            <Button onClick={copyDiagnostics} disabled={loading}>
              {copied ? "已复制到剪贴板 ✓" : "复制诊断包"}
            </Button>
            <Button onClick={() => { bumpCache(); loadInitial(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      {resumed ? (
        <NoticeBanner tone="info" title="已从上次断点继续，补齐了你离开期间的事件" />
      ) : null}

      {problems.length > 0 ? (
        <Card className="border-err/30">
          <CardHeader className="justify-between">
            <CardTitle className="text-err">失败与重试</CardTitle>
            <span className="text-xs text-faint tabular-nums">{problems.length}</span>
          </CardHeader>
          <CardBody>
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full min-w-[520px] text-[13px]">
                <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                  <tr>
                    {["事件", "任务", "时间"].map((h) => (
                      <th key={h} className="px-3 py-2 text-left font-semibold">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {problems.map((e, i) => (
                    <tr
                      key={i}
                      className="cursor-pointer border-t border-line hover:bg-surface-2/60"
                      onClick={() => e.taskId && navigate(`/tasks/${e.taskId}`)}
                    >
                      <td className="px-3 py-2"><Badge tone="warn" className="rounded-md font-mono">{e.eventType}</Badge></td>
                      <td className="px-3 py-2 font-mono text-xs text-faint">{short(e.taskId)}</td>
                      <td className="px-3 py-2 font-mono text-xs text-muted">{fmtTime(e.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </CardBody>
        </Card>
      ) : null}

      <Card>
        <CardHeader className="flex-wrap items-center justify-between gap-3">
          <CardTitle className="flex items-center gap-2">
            <Activity className="size-3.5 text-accent" aria-hidden="true" />
            事件日志
            <span className="text-[11px] font-normal text-faint tabular-nums">
              {visible.length} 条
            </span>
          </CardTitle>
          <span className={`status-badge status-${sse.status}`}>
            <span className="dot-pulse" /> {sse.status === "online" ? "实时" : sse.status}
          </span>
        </CardHeader>
        <div className="border-b border-line px-4 pb-3 sm:px-5">
          <Segmented
            ariaLabel="事件日志筛选"
            value={filter}
            onChange={setFilter}
            options={FILTERS.map((f) => ({ value: f.key, label: f.label }))}
          />
        </div>
        <CardBody className="flex flex-col gap-3">
          {loading ? (
            <LoadingRows />
          ) : error ? (
            <ErrorPanel error={error} onRetry={loadInitial} />
          ) : visible.length === 0 ? (
            <Empty
              icon={<Activity className="size-5" aria-hidden="true" />}
              title="暂无日志"
              hint="发送 Webhook 或运行 Worker 后，任务事件将出现在这里"
            />
          ) : (
            <div className="max-h-[62vh] overflow-auto rounded-lg border border-line">
              <table className="w-full min-w-[520px] text-[13px]">
                <thead className="sticky top-0 bg-surface-2 text-[11px] tracking-wide text-faint">
                  <tr>
                    {["事件", "任务", "时间"].map((h) => (
                      <th key={h} className="px-3 py-2 text-left font-semibold">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {visible.map((e, i) => (
                    <tr
                      key={`${eventKey(e)}-${i}`}
                      className={e.taskId ? "cursor-pointer border-t border-line hover:bg-surface-2/60" : "border-t border-line"}
                      onClick={() => e.taskId && navigate(`/tasks/${e.taskId}`)}
                    >
                      <td className="px-3 py-2">
                        <Badge
                          tone={
                            e.eventType === "task.completed"
                              ? "ok"
                              : e.eventType === "task.failed"
                                ? "err"
                                : e.eventType === "task.retry_scheduled"
                                  ? "warn"
                                  : e.eventType === "task.publishing"
                                    ? "violet"
                                    : e.eventType.startsWith("task.started") || e.eventType === "task.leased" || e.eventType === "task.analysis_usage"
                                      ? "info"
                                      : "neutral"
                          }
                          className="rounded-md font-mono"
                        >
                          {e.eventType}
                        </Badge>
                        {sseHasDetail(e) ? (
                          <span className="ml-2 font-mono text-[11px] text-faint">{usageSummary(e)}</span>
                        ) : null}
                      </td>
                      <td className="px-3 py-2 font-mono text-xs text-faint">{e.taskId ? short(e.taskId) : "—"}</td>
                      <td className="px-3 py-2 font-mono text-xs text-muted">{fmtTime(e.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {hasMore || loadingMore ? (
            <div ref={sentinelRef} className="load-more-hint text-center text-xs text-faint">
              {loadingMore
                ? "加载中…"
                : moreError
                  ? `加载更早日志失败：${moreError}`
                  : "向下滚动加载更早日志"}
            </div>
          ) : null}
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>Webhook 投递</CardTitle>
          <span className="text-xs text-faint tabular-nums">{deliveries.length}</span>
        </CardHeader>
        <CardBody>
          {deliveries.length === 0 ? (
            <Empty
              icon={<Database className="size-5" aria-hidden="true" />}
              title="暂无 Webhook 投递"
              hint="GitHub 事件到达时会记录在这里"
            />
          ) : (
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full min-w-[560px] text-[13px]">
                <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                  <tr>
                    {["事件", "状态", "说明", "时间"].map((h) => (
                      <th key={h} className="px-3 py-2 text-left font-semibold">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {deliveries.map((d, i) => (
                    <tr key={i} className="border-t border-line">
                      <td className="px-3 py-2"><Badge tone="neutral" className="rounded-md font-mono">{d.eventName}</Badge></td>
                      <td className="px-3 py-2"><DeliveryPill status={d.status} /></td>
                      <td className="px-3 py-2 text-muted">{d.outcomeReason ?? "—"}</td>
                      <td className="px-3 py-2 font-mono text-xs text-muted">{fmtTime(d.receivedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

/** Merges two lists of events, deduping by createdAt|taskId|eventType. */
function dedupeMerge(a: LogEvent[], b: LogEvent[]): LogEvent[] {
  const seen = new Set<string>();
  const out: LogEvent[] = [];
  for (const e of [...a, ...b]) {
    const key = eventKey(e);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

function sseHasDetail(e: LogEvent): boolean {
  return e.eventType === "task.analysis_usage";
}

function usageSummary(e: LogEvent): string {
  const d = (e.data ?? {}) as Record<string, unknown>;
  if (typeof d.model !== "string") return "";
  const ms = typeof d.durationMs === "number" ? Math.round(d.durationMs / 100) / 10 : null;
  return `${d.model} · ${ms ?? "?"}s · ${String(d.inputTokens ?? "-")}in/${String(d.outputTokens ?? "-")}out`;
}

function DeliveryPill({ status }: { status: string }) {
  const tone = status === "completed" || status === "processed" ? "ok" : status === "failed" ? "err" : "warn";
  return <Badge tone={tone} dot>{status}</Badge>;
}

function buildBundle(
  rows: LogEvent[],
  deliveries: DeliveryEntry[],
  cfg: RuntimeConfig | null,
  summary: Summary | null,
): string {
  const lines: string[] = [];
  lines.push("AperturePrism 诊断包");
  lines.push("时间: " + new Date().toISOString());
  lines.push("");
  if (cfg) {
    lines.push("-- 运行配置 --");
    lines.push(`监听: ${cfg.host}:${cfg.port}  日志级别: ${cfg.logLevel}`);
    lines.push(`GitHub Webhook: ${cfg.githubWebhookConfigured ? "已配置" : "未配置"}`);
    lines.push(`GitHub App: ${cfg.githubAppConfigured ? "已配置" : "未配置"}`);
    lines.push(`WebUI 认证: ${cfg.webuiAuthEnabled ? "已启用" : "关闭"}`);
    lines.push(`模型 Provider: ${cfg.modelProviders.join(", ") || "无"}`);
    lines.push(`Embedding: ${cfg.embeddingConfigured ? `已配置 (${cfg.embeddingModel})` : "未配置"}`);
  }
  if (summary) {
    lines.push("");
    lines.push("-- 任务统计 --");
    lines.push(`任务总数: ${summary.tasks.total}  状态: ${JSON.stringify(summary.tasks.byStatus)}`);
  }
  const problems = rows.filter((r) => PROBLEM_EVENTS.has(r.eventType));
  lines.push("");
  lines.push(`-- 失败/重试事件 (${problems.length}) --`);
  problems.slice(0, 30).forEach((e) => lines.push(`${e.createdAt}  ${e.eventType}  ${e.taskId}`));
  lines.push("");
  lines.push(`-- 最近事件 (${rows.length}) --`);
  rows.slice(0, 60).forEach((e) => lines.push(`${e.createdAt}  ${e.eventType}  ${e.taskId}`));
  lines.push("");
  lines.push(`-- Webhook 投递 (${deliveries.length}) --`);
  deliveries.forEach((d) =>
    lines.push(`${d.receivedAt}  ${d.eventName}  ${d.status}  ${d.outcomeReason ?? ""}`.trimEnd()),
  );
  return lines.join("\n");
}

function short(id: string) {
  return id.length > 8 ? id.slice(0, 8) : id;
}