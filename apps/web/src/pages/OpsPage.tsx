import { GaugeIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/ops", label: "运维", group: "data", order: 49, icon: PageIcon, render: () => <OpsPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  fetchAlerts,
  fetchMetrics,
  type AlertRecord,
  type MetricsDurationBucket,
  type MetricsSnapshot,
} from "../lib/api";
import { AlertTriangle, Gauge, RefreshCw } from "lucide-react";
import { ErrorPanel, LoadingRows, fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { StatCard } from "../ui/stat";

function avgMs(bucket?: MetricsDurationBucket): string {
  if (!bucket || bucket.count === 0) return "—";
  return `${(bucket.totalMs / bucket.count).toFixed(0)} ms`;
}

/**
 * 运维总览：进程内指标 + 库内实时量规。数据来自 GET /metrics（管理员）。
 * 第一版只读展示；后续可在此页接告警规则。
 */
export function OpsPage() {
  const [data, setData] = useState<MetricsSnapshot | null>(null);
  const [alerts, setAlerts] = useState<AlertRecord[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchMetrics(), fetchAlerts()])
      .then(([snapshot, alertItems]) => {
        setData(snapshot);
        setAlerts(alertItems);
      })
      .catch((err: unknown) => {
        const messageText = err instanceof Error ? err.message : "failed to load metrics";
        setError(
          messageText.includes("403")
            ? "需要管理员权限（403）。"
            : messageText,
        );
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  // 每 15s 自动刷新实时量规与告警（与 Overview/BotPage 一致），无需手动点刷新。
  useEffect(() => {
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load]);

  const counters = data?.counters ?? {};
  const durations = data?.durations ?? {};
  const gauges = data?.gauges ?? {};

  const webhookOutcomes = Object.entries(counters).filter(([key]) =>
    key.startsWith("webhook.outcome."),
  );

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="运维"
        description="运行时指标（进程内计数 + 库内实时量规）；数据从本次启动开始累计"
        actions={
          <Button onClick={load} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading && !data ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Gauge className="size-3.5 text-accent" aria-hidden="true" />
                实时量规
              </CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
                <StatCard tone="accent" label="待处理任务（队列）" value={gauges["queue.depth"] ?? "—"} />
                <StatCard tone="info" label="在途任务" value={gauges["tasks.inflight"] ?? "—"} />
                <StatCard tone="ok" label="已追踪仓库" value={gauges["repositories.count"] ?? "—"} />
                <StatCard tone="err" label="失败任务（死信）" value={gauges["tasks.failed"] ?? "—"} />
                <StatCard tone="warn" label="滞留任务（心跳超时）" value={gauges["tasks.stale"] ?? "—"} />
              </div>
              {(gauges["tasks.failed"] ?? 0) > 0 || (gauges["tasks.stale"] ?? 0) > 0 ? (
                <p className="text-xs leading-relaxed text-warn">
                  有失败/滞留任务：可到「审查队列」勾选失败任务重新入队；滞留任务会由租约恢复机制自动回收（lease 过期后重新可领取）。
                </p>
              ) : null}
            </CardBody>
          </Card>

          {alerts.length > 0 ? (
            <Card>
              <CardHeader>
                <CardTitle className="flex items-center gap-2">
                  <AlertTriangle className="size-3.5 text-warn" aria-hidden="true" />
                  系统告警
                </CardTitle>
              </CardHeader>
              <CardBody className="flex flex-col gap-2">
                {alerts.map((alert) => (
                  <div
                    key={alert.id}
                    className={
                      alert.status === "active"
                        ? alert.severity === "critical"
                          ? "flex flex-wrap items-center gap-3 rounded-lg border border-err/30 bg-err/8 px-3.5 py-3"
                          : "flex flex-wrap items-center gap-3 rounded-lg border border-warn/30 bg-warn/8 px-3.5 py-3"
                        : "flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface-2/40 px-3.5 py-3"
                    }
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-semibold text-text">{alert.message}</div>
                      <div className="mt-0.5 text-xs text-faint">
                        {alert.status === "active" ? "持续中" : "已恢复"} ·{" "}
                        {alert.status === "active" ? "首次出现" : "最后出现"}{" "}
                        {fmtTime(alert.status === "active" ? alert.firstAt : alert.lastAt)}
                      </div>
                    </div>
                    <Badge tone={alert.severity === "critical" ? "err" : alert.severity === "warning" ? "warn" : "info"}>
                      {alert.severity}
                    </Badge>
                  </div>
                ))}
              </CardBody>
            </Card>
          ) : null}

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle>请求与 Webhook</CardTitle></CardHeader>
              <CardBody className="flex flex-col gap-3">
                <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-4 gap-y-2.5">
                  <dt className="text-xs text-faint">API 请求总数</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{counters["http.requests"] ?? 0}</dd>
                  <dt className="text-xs text-faint">5xx 错误</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{counters["http.errors_5xx"] ?? 0}</dd>
                  <dt className="text-xs text-faint">平均请求耗时</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{avgMs(durations["http.request_ms"])}</dd>
                  <dt className="text-xs text-faint">Webhook 投递</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{counters["webhook.deliveries"] ?? 0}</dd>
                </dl>
                {webhookOutcomes.length > 0 ? (
                  <div className="flex flex-wrap gap-1.5">
                    {webhookOutcomes.map(([key, value]) => (
                      <Badge key={key} tone="neutral" className="font-mono">
                        {key.replace("webhook.outcome.", "")} · {value}
                      </Badge>
                    ))}
                  </div>
                ) : null}
              </CardBody>
            </Card>

            <Card>
              <CardHeader><CardTitle>仓库同步</CardTitle></CardHeader>
              <CardBody>
                <dl className="grid grid-cols-[150px_minmax(0,1fr)] gap-x-4 gap-y-2.5">
                  <dt className="text-xs text-faint">同步次数</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{counters["repositories.sync_runs"] ?? 0}</dd>
                  <dt className="text-xs text-faint">平均同步耗时</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{avgMs(durations["repositories.sync_ms"])}</dd>
                  <dt className="text-xs text-faint">累计清理仓库（取消授权/移除安装）</dt>
                  <dd className="font-mono text-[13px] text-text tabular-nums">{counters["repositories.sync_removed"] ?? 0}</dd>
                </dl>
              </CardBody>
            </Card>
          </div>

          <p className="text-xs text-faint">
            {data
              ? `指标自 ${new Date(data.since).toLocaleString()} 起累计。当前为进程内快照，容器重启会清零。`
              : null}
          </p>
        </div>
      )}
    </div>
  );
}
