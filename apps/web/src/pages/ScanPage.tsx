import { RadarIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/scan", label: "仓库扫描", group: "data", order: 45, icon: PageIcon, render: () => <ScanPage /> }];

import { useCallback, useEffect, useState } from "react";
import { Radar, RefreshCw } from "lucide-react";
import {
  bumpCache,
  fetchScanRuns,
  fetchScansConfig,
  saveScansConfig,
  triggerScan,
  type ScanConfigItem,
  type ScanRun,
} from "../lib/api";
import { fmtTime } from "../components/ui";
import { useToast } from "../components/Toast";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { Empty, ErrorPanel, LoadingRows } from "../ui/states";

export function ScanPage() {
  const [config, setConfig] = useState<{ enabled: boolean; items: ScanConfigItem[] } | null>(null);
  const [runs, setRuns] = useState<ScanRun[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [globalBusy, setGlobalBusy] = useState(false);
  const [saving, setSaving] = useState<string | null>(null);
  // Per-repo draft edits, keyed by repositoryId.
  const [drafts, setDrafts] = useState<Record<string, Partial<ScanConfigItem>>>({});
  const toast = useToast();

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchScansConfig(), fetchScanRuns(0, 30).catch(() => null)])
      .then(([cfg, runsData]) => {
        setConfig(cfg);
        setRuns(runsData?.items ?? []);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load scan config");
        setConfig(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const runScan = async () => {
    setTriggering(true);
    try {
      await triggerScan();
      toast.success("已触发仓库扫描，scan-worker 将在下一轮执行（1 分钟内）。");
      setTimeout(load, 4000);
    } catch (err) {
      toast.error(`触发失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setTriggering(false);
    }
  };

  const [dailyTime, setDailyTime] = useState("");
  useEffect(() => {
    setDailyTime(config?.dailyTime ?? "");
  }, [config?.dailyTime]);
  const saveDailyTime = async (value: string) => {
    setGlobalBusy(true);
    try {
      await saveScansConfig({ dailyTime: value || null });
      toast.success(value ? `已设置每天 ${value} 扫描` : "已改回按各仓库间隔扫描");
      bumpCache();
      load();
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setGlobalBusy(false);
    }
  };

  const toggleGlobal = async () => {
    if (!config) return;
    setGlobalBusy(true);
    try {
      await saveScansConfig({ enabled: !config.enabled });
      toast.success(config.enabled ? "已暂停全局定时扫描（手动触发仍可用）" : "已启用全局定时扫描");
      bumpCache();
      load();
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setGlobalBusy(false);
    }
  };

  const patch = (repositoryId: string, value: Partial<ScanConfigItem>) => {
    setDrafts((prev) => ({ ...prev, [repositoryId]: { ...prev[repositoryId], ...value } }));
  };

  const draftOf = (item: ScanConfigItem): ScanConfigItem => ({
    ...item,
    ...(drafts[item.repositoryId] ?? {}),
  });

  const saveRepo = async (item: ScanConfigItem) => {
    const draft = draftOf(item);
    setSaving(item.repositoryId);
    try {
      await saveScansConfig({
        repositoryId: item.repositoryId,
        enabled: draft.enabled,
        intervalMinutes: draft.intervalMinutes,
        maxIssues: draft.maxIssues,
        maxPrs: draft.maxPrs,
        autoAnalyzeIssues: draft.autoAnalyzeIssues,
        autoAnalyzePrs: draft.autoAnalyzePrs,
        createTrackingIssues: draft.createTrackingIssues,
      });
      toast.success(`${draft.fullName} 扫描配置已保存`);
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[item.repositoryId];
        return next;
      });
      bumpCache();
      load();
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setSaving(null);
    }
  };

  const num = (value: string, fallback: number): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : fallback;
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="仓库扫描"
        description="定时扫描已安装仓库的 Issue / PR，自动创建分析任务与跟踪 Issue"
        actions={
          <>
            <Button onClick={runScan} disabled={triggering}>
              <Radar className="size-3.5" aria-hidden="true" />
              {triggering ? "触发中…" : "立即扫描"}
            </Button>
            <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading || !config ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader className="flex-col items-start gap-1">
              <CardTitle>全局开关</CardTitle>
              <span className="text-xs text-faint">
                控制所有仓库的定时扫描；手动「立即扫描」始终可用
              </span>
            </CardHeader>
            <CardBody className="flex flex-wrap items-center gap-3">
              <Badge tone={config.enabled ? "ok" : "neutral"} dot>
                {config.enabled ? "定时扫描已启用" : "定时扫描已暂停"}
              </Badge>
              <Button onClick={toggleGlobal} disabled={globalBusy}>
                {globalBusy ? "保存中…" : config.enabled ? "暂停定时扫描" : "启用定时扫描"}
              </Button>
              <label className="flex items-center gap-2 text-sm text-muted">
                每天扫描时间
                <Input
                  className="w-[110px]"
                  type="time"
                  value={dailyTime}
                  disabled={globalBusy}
                  onChange={(event) => setDailyTime(event.target.value)}
                  onBlur={() => {
                    if (dailyTime !== (config.dailyTime ?? "")) void saveDailyTime(dailyTime);
                  }}
                />
              </label>
              <span className="text-xs text-faint">留空则按下方各仓库的间隔扫描</span>
            </CardBody>
          </Card>

          <Card>
            <CardHeader className="justify-between">
              <CardTitle>仓库扫描配置</CardTitle>
              <MonoTag>{config.items.length} 个仓库</MonoTag>
            </CardHeader>
            <CardBody>
              {config.items.length === 0 ? (
                <Empty
                  icon={<Radar className="size-5" aria-hidden="true" />}
                  title="暂无已安装仓库"
                  hint="同步 GitHub App 安装仓库后，可在此逐仓库配置扫描"
                />
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full min-w-[760px] text-[13px]">
                    <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                      <tr>
                        <th className="px-3 py-2.5 text-left font-semibold">仓库</th>
                        <th className="px-3 py-2.5 text-left font-semibold">启用</th>
                        <th className="px-3 py-2.5 text-left font-semibold">间隔（分钟）</th>
                        <th className="px-3 py-2.5 text-left font-semibold">上限 Issue / PR</th>
                        <th className="px-3 py-2.5 text-left font-semibold">自动分析</th>
                        <th className="px-3 py-2.5 text-left font-semibold">跟踪 Issue</th>
                        <th className="px-3 py-2.5" />
                      </tr>
                    </thead>
                    <tbody>
                      {config.items.map((item) => {
                        const draft = draftOf(item);
                        const dirty = Boolean(drafts[item.repositoryId]);
                        return (
                          <tr key={item.repositoryId} className="border-t border-line">
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-2">
                                <span className="font-mono text-xs text-text">{draft.fullName}</span>
                                {!item.installed && <Badge tone="neutral">未安装</Badge>}
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <input type="checkbox" checked={draft.enabled} className="size-3.5 accent-[var(--rd-accent)]" onChange={(event) => patch(item.repositoryId, { enabled: event.target.checked })} />
                            </td>
                            <td className="px-3 py-2.5">
                              <Input className="w-[88px]" type="number" min={1} value={draft.intervalMinutes} onChange={(event) => patch(item.repositoryId, { intervalMinutes: num(event.target.value, draft.intervalMinutes) })} data-lpignore="true" />
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-1.5">
                                <Input className="w-16" type="number" min={1} value={draft.maxIssues} onChange={(event) => patch(item.repositoryId, { maxIssues: num(event.target.value, draft.maxIssues) })} data-lpignore="true" />
                                <span className="text-faint">/</span>
                                <Input className="w-16" type="number" min={1} value={draft.maxPrs} onChange={(event) => patch(item.repositoryId, { maxPrs: num(event.target.value, draft.maxPrs) })} data-lpignore="true" />
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <div className="flex items-center gap-3 whitespace-nowrap text-xs">
                                <label className="flex items-center gap-1.5">
                                  <input type="checkbox" className="size-3.5 accent-[var(--rd-accent)]" checked={draft.autoAnalyzeIssues} onChange={(event) => patch(item.repositoryId, { autoAnalyzeIssues: event.target.checked })} />
                                  Issue
                                </label>
                                <label className="flex items-center gap-1.5">
                                  <input type="checkbox" className="size-3.5 accent-[var(--rd-accent)]" checked={draft.autoAnalyzePrs} onChange={(event) => patch(item.repositoryId, { autoAnalyzePrs: event.target.checked })} />
                                  PR
                                </label>
                              </div>
                            </td>
                            <td className="px-3 py-2.5">
                              <input type="checkbox" className="size-3.5 accent-[var(--rd-accent)]" checked={draft.createTrackingIssues} onChange={(event) => patch(item.repositoryId, { createTrackingIssues: event.target.checked })} />
                            </td>
                            <td className="px-3 py-2.5 text-right">
                              {dirty ? (
                                <Button
                                  size="sm"
                                  variant="primary"
                                  onClick={() => saveRepo(item)}
                                  disabled={saving === item.repositoryId}
                                >
                                  {saving === item.repositoryId ? "保存中…" : "保存"}
                                </Button>
                              ) : (
                                <span className="text-xs text-faint">已保存</span>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader className="justify-between">
              <CardTitle>扫描历史</CardTitle>
              <MonoTag>{runs.length} 条</MonoTag>
            </CardHeader>
            <CardBody>
              {runs.length === 0 ? (
                <p className="text-xs text-faint">
                  尚无扫描记录。scan-worker 运行后（或点击「立即扫描」）会在这里出现每次扫描结果。
                </p>
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full min-w-[760px] text-[13px]">
                    <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                      <tr>
                        {["时间", "仓库", "触发", "状态", "Issue / PR", "新任务", "跟踪 Issue", "跳过"].map((h) => (
                          <th key={h} className="px-3 py-2.5 text-left font-semibold">{h}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((run) => (
                        <tr key={run.id} className="border-t border-line">
                          <td className="px-3 py-2.5 font-mono text-xs text-muted">{fmtTime(run.startedAt)}</td>
                          <td className="px-3 py-2.5 font-mono text-xs text-text">{run.repositoryFullName ?? "–"}</td>
                          <td className="px-3 py-2.5">{run.trigger === "manual" ? "手动" : "定时"}</td>
                          <td className="px-3 py-2.5">
                            {run.status === "running" ? (
                              <Badge tone="info" dot>运行中</Badge>
                            ) : run.status === "failed" ? (
                              <Badge tone="err" dot>
                                <span title={run.error ?? ""}>失败</span>
                              </Badge>
                            ) : (
                              <Badge tone="ok" dot>完成</Badge>
                            )}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-xs tabular-nums">{run.scannedIssues} / {run.scannedPrs}</td>
                          <td className="px-3 py-2.5 font-mono text-xs tabular-nums">{run.createdIssueTasks} Issue · {run.createdPrTasks} PR</td>
                          <td className="px-3 py-2.5 font-mono text-xs tabular-nums">{run.createdTrackingIssues}</td>
                          <td className="px-3 py-2.5 font-mono text-xs tabular-nums">{run.skipped}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
