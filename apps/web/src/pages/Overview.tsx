import { GridIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/", label: "仪表盘", group: "home", order: 0, icon: PageIcon, render: ({ sse }) => <Overview sse={sse} /> }];

import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Activity,
  Bug,
  CheckCircle2,
  Database,
  GitPullRequest,
  ListChecks,
  Loader2,
  RefreshCw,
  Server,
  XCircle,
  Zap,
} from "lucide-react";
import { bumpCache, fetchHealth, fetchSummary, STATUS_ORDER, type ReadyHealth, type Summary } from "../lib/api";
import type { SseState } from "../hooks/useSse";
import { navigate } from "../hooks/useHash";
import { JsonBlock } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Empty, ErrorPanel } from "../ui/states";
import { NoticeBanner } from "../ui/notice-banner";
import { cn } from "../ui/cn";

const STATUS_META: Record<string, { color: string; label: string }> = {
  running: { color: "var(--rd-info)", label: "运行中" },
  queued: { color: "var(--rd-warn)", label: "排队中" },
  publishing: { color: "var(--rd-violet)", label: "发布中" },
  completed: { color: "var(--rd-ok)", label: "已完成" },
  failed: { color: "var(--rd-err)", label: "失败" },
  retry_wait: { color: "#c4b5fd", label: "重试等待" },
  canceled: { color: "var(--rd-faint)", label: "已取消" },
};

export function Overview({ sse }: { sse: SseState }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [health, setHealth] = useState<ReadyHealth | null>(null);
  const [healthError, setHealthError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(() => {
    setError(null);
    fetchSummary()
      .then(setSummary)
      .catch((err: unknown) => setError(err instanceof Error ? err.message : "failed"));
    setHealthError(null);
    fetchHealth()
      .then((result) => result.kind === "ready" && setHealth(result.data))
      .catch((err: unknown) => {
        setHealth(null);
        setHealthError(err instanceof Error ? err.message : "health failed");
      });
  }, []);

  useEffect(() => {
    refresh();
    const timer = setInterval(refresh, 15_000);
    return () => clearInterval(timer);
  }, [refresh]);

  const tasks = summary?.tasks;
  const byStatus = tasks?.byStatus ?? {};
  const running =
    (byStatus.running ?? 0) + (byStatus.leased ?? 0) + (byStatus.publishing ?? 0);
  const results = summary?.results ?? { issue: 0, pr: 0 };
  const events = sse.events.slice().reverse();

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="概览"
        description="任务、分析结果与模型路由的实时总览"
        actions={
          <Button
            onClick={() => {
              bumpCache();
              refresh();
            }}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={refresh} />
      ) : (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
          <Kpi value={tasks?.total ?? "–"} label="任务总数" tone="accent" icon={<ListChecks className="size-3.5" aria-hidden="true" />} />
          <Kpi value={running} label="进行中" tone="info" icon={<Loader2 className="size-3.5" aria-hidden="true" />} />
          <Kpi value={byStatus.completed ?? 0} label="已完成" tone="ok" icon={<CheckCircle2 className="size-3.5" aria-hidden="true" />} />
          <Kpi value={byStatus.failed ?? 0} label="失败" tone="err" icon={<XCircle className="size-3.5" aria-hidden="true" />} />
          <Kpi value={results.issue} label="Issue 结果" tone="violet" icon={<Bug className="size-3.5" aria-hidden="true" />} />
          <Kpi value={results.pr} label="PR 结果" tone="info" icon={<GitPullRequest className="size-3.5" aria-hidden="true" />} />
        </div>
      )}

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader className="justify-between">
            <CardTitle>任务状态分布</CardTitle>
            <span className="text-xs text-faint tabular-nums">共 {tasks?.total ?? "–"} 个任务</span>
          </CardHeader>
          <CardBody className="flex flex-col gap-4">
            {!tasks ? (
              <p className="text-xs text-faint">等待数据…</p>
            ) : (
              <div className="flex flex-col gap-2.5">
                {STATUS_ORDER.filter((s) => (byStatus[s] ?? 0) > 0).map((s) => {
                  const total = Math.max(tasks.total, 1);
                  const count = byStatus[s] ?? 0;
                  const meta = STATUS_META[s] ?? { color: "var(--rd-faint)", label: s };
                  return (
                    <div
                      className="grid grid-cols-[64px_minmax(0,1fr)_32px] items-center gap-3"
                      key={s}
                    >
                      <span className="truncate text-xs text-muted">{meta.label}</span>
                      <span className="block h-1.5 overflow-hidden rounded-full bg-surface-2">
                        <span
                          className="block h-full rounded-full"
                          style={{ width: `${Math.round((count / total) * 100)}%`, background: meta.color }}
                        />
                      </span>
                      <span className="text-right font-mono text-xs text-muted tabular-nums">{count}</span>
                    </div>
                  );
                })}
                {tasks.total === 0 ? <p className="text-xs text-faint">暂无任务</p> : null}
              </div>
            )}
            <div className="-mb-1 border-t border-line pt-3">
              <Button
                variant="ghost"
                size="sm"
                className="-ml-2"
                onClick={() => navigate("/tasks")}
              >
                查看任务队列 →
              </Button>
            </div>
          </CardBody>
        </Card>

        <HealthPanel health={health} error={healthError} />
      </div>

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>实时事件流</CardTitle>
          <MonoTag>seq {sse.lastSeq || "–"}</MonoTag>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {sse.hasGap ? (
            <NoticeBanner tone="warn" title="检测到序列缺口，可触发一次性回放" />
          ) : null}
          {sse.status === "offline" ? (
            <p className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err">
              事件流已断开，正在自动重连…
            </p>
          ) : events.length === 0 ? (
            sse.status === "online" ? (
              <Empty
                icon={<Activity className="size-5" aria-hidden="true" />}
                title="等待事件"
                hint="发送 Webhook 或运行 Worker 后，任务状态将实时出现在这里"
              />
            ) : (
              <p className="text-xs text-faint">正在建立事件流…</p>
            )
          ) : (
            <ul className="rd-scroll flex max-h-[420px] flex-col gap-2 overflow-y-auto pr-1">
              {events.map((event, index) => (
                <li
                  key={`${event.seq}-${index}`}
                  className="rounded-lg border border-line bg-surface-2/60 px-3 py-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="font-mono text-[11px] font-semibold text-accent">
                      #{event.seq}
                    </code>
                    <Badge tone="ok" className="rounded-md font-mono text-[11px]">
                      {event.type}
                    </Badge>
                  </div>
                  <div className="rd-scroll mt-2 max-h-[220px] overflow-auto">
                    <JsonBlock data={event.data} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardBody>
      </Card>
    </div>
  );
}

const KPI_TONE: Record<string, string> = {
  accent: "border-accent/25 bg-accent/10 text-accent",
  info: "border-info/25 bg-info/10 text-info",
  ok: "border-ok/25 bg-ok/10 text-ok",
  err: "border-err/25 bg-err/10 text-err",
  violet: "border-violet/25 bg-violet/10 text-violet",
};

function Kpi(props: { value: ReactNode; label: string; tone: string; icon?: ReactNode }) {
  const tone = KPI_TONE[props.tone] ?? KPI_TONE.accent;
  return (
    <div className="rounded-xl border border-line bg-surface px-4 py-3.5">
      <div className="flex items-center gap-2">
        <span
          className={cn(
            "flex size-6 shrink-0 items-center justify-center rounded-md border",
            tone,
          )}
        >
          {props.icon}
        </span>
        <span className="truncate text-xs text-muted">{props.label}</span>
      </div>
      <div className="mt-2 font-mono text-2xl font-semibold tracking-tight text-text tabular-nums">
        {props.value}
      </div>
    </div>
  );
}

function HealthPanel(props: { health: ReadyHealth | null; error: string | null }) {
  const deps = props.health
    ? [
        { name: "PostgreSQL", status: props.health.dependencies.database.status, icon: <Database className="size-3.5" aria-hidden="true" /> },
        { name: "Redis", status: props.health.dependencies.redis.status, icon: <Server className="size-3.5" aria-hidden="true" /> },
      ]
    : [];
  const healthy = props.health?.status === "ok";
  return (
    <Card>
      <CardHeader className="justify-between">
        <CardTitle>依赖健康</CardTitle>
        <div className="flex items-center gap-2">
          <Zap className="size-3.5 text-faint" aria-hidden="true" />
          {props.health ? (
            <Badge tone={healthy ? "ok" : "err"} dot>
              {healthy ? "就绪" : "降级"}
            </Badge>
          ) : (
            <Badge tone="neutral" dot>
              —
            </Badge>
          )}
        </div>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        {props.error ? (
          <p className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err">
            无法连接 API：{props.error}
          </p>
        ) : !props.health ? (
          <p className="text-xs text-faint">正在读取依赖状态…</p>
        ) : (
          <div className="flex flex-col gap-3">
            {deps.map((d) => {
              const ok = d.status === "ok";
              return (
                <div
                  className="grid grid-cols-[96px_minmax(0,1fr)_36px] items-center gap-3"
                  key={d.name}
                >
                  <span className="flex items-center gap-1.5 text-xs text-muted">
                    <span className="text-faint">{d.icon}</span>
                    {d.name}
                  </span>
                  <span className="block h-1.5 overflow-hidden rounded-full bg-surface-2">
                    <span
                      className="block h-full w-full rounded-full"
                      style={{ background: ok ? "var(--rd-ok)" : "var(--rd-err)" }}
                    />
                  </span>
                  <span
                    className={cn(
                      "text-right font-mono text-xs",
                      ok ? "text-ok" : "text-err",
                    )}
                  >
                    {ok ? "正常" : "异常"}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </CardBody>
    </Card>
  );
}