/** 趋势直接来自真实交付账本；日桶使用 UTC，避免把本地日期误当成服务端日期。 */
import { useEffect, useState } from "react";
import { BarChart3, RefreshCw } from "lucide-react";
import { PagedList } from "../../components/workbench";
import {
  workbench,
  explainWorkbenchError,
  type WorkbenchTrends,
} from "../../lib/workbench";
import type { WorkbenchTab } from "../../lib/workbench-tabs";
import { Button } from "../../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../../ui/card";
import { Select } from "../../ui/input";
import { Skeleton } from "../../ui/states";
import { cn } from "../../ui/cn";
export const tab: WorkbenchTab = {
  id: "trends",
  label: "趋势与健康",
  description: "按真实审查交付记录分析结果趋势、规则信号和未解决问题的年龄。",
  order: 100,
  render: ({ repository }) => <Trends repository={repository} />,
};
export function Trends({ repository }: { repository: string }) {
  const [days, setDays] = useState(30);
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<WorkbenchTrends | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [metric, setMetric] = useState<"reviews" | "imported" | "resolved">(
    "reviews",
  );
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setData(null);
    workbench
      .trends(repository, days, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(explainWorkbenchError(reason));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [repository, days, revision]);
  const maximum = data
    ? Math.max(1, ...data.daily.map((item) => item[metric]))
    : 1;
  const metricLabel =
    metric === "reviews" ? "完成审查" : metric === "imported" ? "导入发现" : "解决发现";
  return (
    <div className="flex flex-col gap-4">
      <Card>
        <CardHeader className="justify-between">
          <div className="min-w-0">
            <CardTitle>审查趋势与规则健康</CardTitle>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              所有日桶按 UTC 日期归档。没有真实审查交付时显示 0，不从任务计划或模拟数据推断吞吐。
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-muted">
              窗口
              <Select
                className="h-8"
                value={days}
                onChange={(event) => setDays(Number(event.target.value))}
              >
                <option value={7}>最近 7 天</option>
                <option value={30}>最近 30 天</option>
                <option value={90}>最近 90 天</option>
              </Select>
            </label>
            <Button
              size="sm"
              className="h-8"
              disabled={loading}
              onClick={() => setRevision((value) => value + 1)}
            >
              <RefreshCw
                className={cn("size-3.5", loading && "animate-spin")}
                aria-hidden="true"
              />
              刷新趋势
            </Button>
          </div>
        </CardHeader>
        <CardBody className="flex flex-col gap-5">
          {loading ? (
            <div className="flex flex-col gap-3" role="status" aria-label="加载真实账本统计中…">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {Array.from({ length: 4 }).map((_, i) => (
                  <Skeleton key={i} className="h-20" />
                ))}
              </div>
              <Skeleton className="h-44" />
              <span className="text-xs text-faint">加载真实账本统计中…</span>
            </div>
          ) : error ? (
            <p
              role="alert"
              className="rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err"
            >
              {error}
            </p>
          ) : data ? (
            <>
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                {(
                  [
                    ["完成审查", data.totals.reviews],
                    ["导入发现", data.totals.imported],
                    ["解决发现", data.totals.resolved],
                    ["重新出现", data.totals.reopenedFindings],
                  ] as [string, number][]
                ).map(([label, value]) => (
                  <div
                    className="rounded-xl border border-line bg-surface-2 px-4 py-3"
                    key={label}
                  >
                    <div className="text-[11px] font-medium tracking-wide text-faint">
                      {label}
                    </div>
                    <div className="mt-1 font-mono text-2xl font-semibold tracking-tight text-text tabular-nums">
                      {value.toLocaleString()}
                    </div>
                  </div>
                ))}
              </div>

              <dl className="grid gap-x-6 gap-y-2 rounded-xl border border-line px-4 py-3 text-[13px] sm:grid-cols-3">
                <div>
                  <dt className="text-[11px] text-faint">门禁失败率</dt>
                  <dd className="mt-0.5 font-mono font-medium text-text">
                    {(data.totals.failRate * 100).toFixed(1)}%
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-faint">已修复发现</dt>
                  <dd className="mt-0.5 font-mono font-medium text-text">
                    {data.totals.fixedFindings}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11px] text-faint">统计范围（UTC）</dt>
                  <dd className="mt-0.5 font-mono text-xs text-muted">
                    {data.since.slice(0, 10)} — {data.until.slice(0, 10)}
                  </dd>
                </div>
              </dl>

              <section>
                <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="flex items-center gap-2 text-[13px] font-medium text-text">
                    <BarChart3 className="size-4 text-accent" aria-hidden="true" />
                    每日趋势
                  </div>
                  <label className="flex items-center gap-2 text-xs text-muted">
                    每日指标
                    <Select
                      className="h-8"
                      value={metric}
                      onChange={(event) =>
                        setMetric(event.target.value as typeof metric)
                      }
                    >
                      <option value="reviews">完成审查</option>
                      <option value="imported">导入发现</option>
                      <option value="resolved">解决发现</option>
                    </Select>
                  </label>
                </div>
                <div
                  className="rd-trend-chart flex h-44 items-end gap-[3px] rounded-xl border border-line bg-surface-2/60 px-3 pt-4 pb-2"
                  role="img"
                  aria-label={`每日${metricLabel}，完整数字见下方表格`}
                >
                  {data.daily.map((day, index) => {
                    const pct = (day[metric] / maximum) * 100;
                    const showLabel =
                      index === 0 ||
                      index === data.daily.length - 1 ||
                      index % 5 === 0;
                    return (
                      <div
                        className="group flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1"
                        key={day.date}
                        title={`${day.date}：${day[metric]}`}
                      >
                        <div className="flex w-full flex-1 items-end justify-center">
                          <span
                            className={cn(
                              "block min-h-[2px] w-full max-w-4 rounded-t-[3px] transition-colors",
                              day[metric] > 0
                                ? "bg-accent/70 group-hover:bg-accent"
                                : "bg-line-strong",
                            )}
                            style={{ height: `${pct}%` }}
                          />
                        </div>
                        <small
                          className={cn(
                            "font-mono text-[10px] whitespace-nowrap text-faint",
                            !showLabel && "opacity-0",
                          )}
                        >
                          {day.date.slice(5)}
                        </small>
                      </div>
                    );
                  })}
                </div>
              </section>

              <details className="group rounded-xl border border-line">
                <summary className="flex cursor-pointer list-none items-center justify-between px-4 py-2.5 text-xs font-medium text-muted select-none hover:text-text">
                  每日完整数据
                  <span className="text-faint transition-transform group-open:rotate-90">›</span>
                </summary>
                <div className="rd-scroll overflow-x-auto border-t border-line">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-line text-[11px] tracking-wider text-faint uppercase">
                        <th className="px-4 py-2 font-medium">UTC 日期</th>
                        <th className="px-3 py-2 font-medium">完成审查</th>
                        <th className="px-3 py-2 font-medium">导入</th>
                        <th className="px-3 py-2 font-medium">解决</th>
                        <th className="px-3 py-2 font-medium">门禁通过</th>
                        <th className="px-3 py-2 font-medium">门禁提醒</th>
                        <th className="px-4 py-2 font-medium">门禁失败</th>
                      </tr>
                    </thead>
                    <tbody>
                      {data.daily.map((day) => (
                        <tr key={day.date} className="border-b border-line/60 last:border-0">
                          <td className="px-4 py-2 font-mono text-text">{day.date}</td>
                          <td className="px-3 py-2 font-mono text-muted">{day.reviews}</td>
                          <td className="px-3 py-2 font-mono text-muted">{day.imported}</td>
                          <td className="px-3 py-2 font-mono text-muted">{day.resolved}</td>
                          <td className="px-3 py-2 font-mono text-muted">{day.gatePass}</td>
                          <td className="px-3 py-2 font-mono text-muted">{day.gateWarn}</td>
                          <td className="px-4 py-2 font-mono text-muted">{day.gateFail}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>

              <section>
                <h3 className="mb-2 text-[13px] font-medium text-text">未解决发现年龄</h3>
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  {(
                    [
                      ["不足 7 天", data.aging.under7Days],
                      ["7–30 天", data.aging.days7To30],
                      ["30–90 天", data.aging.days30To90],
                      ["超过 90 天", data.aging.over90Days],
                    ] as [string, number][]
                  ).map(([label, value]) => (
                    <div
                      className="rounded-lg border border-line bg-surface-2 px-3 py-2.5"
                      key={label}
                    >
                      <div className="text-[11px] text-faint">{label}</div>
                      <div className="mt-0.5 font-mono text-lg font-semibold text-text tabular-nums">
                        {value}
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            </>
          ) : null}
        </CardBody>
      </Card>

      {data ? (
        <>
          <Card>
            <CardHeader>
              <CardTitle>规则健康</CardTitle>
            </CardHeader>
            <CardBody>
              <PagedList
                items={data.rules}
                label="规则"
                searchText={(rule) => rule.ruleId}
                pageSize={10}
                render={(rule) => (
                  <article
                    className="mb-2.5 rounded-xl border border-line bg-surface-2/60 px-4 py-3 last:mb-0"
                    key={rule.ruleId}
                  >
                    <strong className="font-mono text-[13px] font-semibold text-text">
                      {rule.ruleId}
                    </strong>
                    <dl className="mt-2 grid grid-cols-2 gap-x-4 gap-y-1.5 text-xs sm:grid-cols-4">
                      {(
                        [
                          ["未解决", rule.open],
                          ["已修复", rule.fixed],
                          ["误报", rule.falsePositive],
                          ["接受风险", rule.acceptedRisk],
                          ["人工反馈", rule.feedback],
                          ["有用反馈", rule.usefulFeedback],
                          [
                            "中位修复时间",
                            rule.medianFixHours === null
                              ? "暂无已修复样本"
                              : `${rule.medianFixHours.toFixed(1)} 小时`,
                          ],
                        ] as [string, string | number][]
                      ).map(([label, value]) => (
                        <div key={label} className="flex items-baseline justify-between gap-2">
                          <dt className="text-faint">{label}</dt>
                          <dd className="font-mono text-text">{value}</dd>
                        </div>
                      ))}
                    </dl>
                  </article>
                )}
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>问题负责人</CardTitle>
            </CardHeader>
            <div className="rd-scroll overflow-x-auto">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[11px] tracking-wider text-faint uppercase">
                    <th className="px-4 py-2.5 font-medium">负责人</th>
                    <th className="px-3 py-2.5 font-medium">未解决</th>
                    <th className="px-3 py-2.5 font-medium">严重</th>
                    <th className="px-3 py-2.5 font-medium">高危</th>
                    <th className="px-4 py-2.5 font-medium">最久未解决</th>
                  </tr>
                </thead>
                <tbody>
                  {data.owners.map((owner) => (
                    <tr key={owner.assignee} className="border-b border-line/70 last:border-0">
                      <td className="px-4 py-2.5 text-text">
                        {owner.assignee || "尚未分配"}
                      </td>
                      <td className="px-3 py-2.5 font-mono text-xs text-muted">{owner.open}</td>
                      <td className="px-3 py-2.5 font-mono text-xs text-muted">{owner.critical}</td>
                      <td className="px-3 py-2.5 font-mono text-xs text-muted">{owner.high}</td>
                      <td className="px-4 py-2.5 font-mono text-xs text-muted">
                        {owner.oldestDays} 天
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        </>
      ) : null}
    </div>
  );
}