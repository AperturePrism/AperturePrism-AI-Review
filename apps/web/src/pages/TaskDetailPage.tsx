import { useCallback, useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Cpu,
  Play,
  XCircle,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import {
  cancelTasks,
  fetchTaskCheckRun,
  fetchTaskDetail,
  rerunTasks,
  type CheckRunStatus,
  type TaskDetail,
} from "../lib/api";
import { navigate } from "../hooks/useHash";
import { CANCELABLE_STATUS } from "./TasksPage";
import { fmtTime, timeAgo } from "../components/ui";
import { explainError } from "../lib/errors";
import { useToast } from "../components/Toast";
import { Button } from "../ui/button";
import { Badge, MonoTag, StatusPill, TypeChip, type Tone } from "../ui/badge";
import { Card, CardHeader, CardTitle, CardBody } from "../ui/card";
import { ErrorPanel, LoadingRows } from "../ui/states";
import { cn } from "../ui/cn";

const EVENT_META: Record<
  string,
  { icon: LucideIcon; tone: Tone; label: string }
> = {
  "task.created": { icon: Clock, tone: "neutral", label: "创建" },
  "task.leased": { icon: Play, tone: "info", label: "领取租约" },
  "task.started": { icon: Play, tone: "info", label: "开始处理" },
  "task.analysis_usage": { icon: Cpu, tone: "accent", label: "模型分析" },
  "task.publishing": { icon: Cpu, tone: "violet", label: "发布评论" },
  "task.completed": { icon: CheckCircle2, tone: "ok", label: "已完成" },
  "task.failed": { icon: XCircle, tone: "err", label: "失败" },
  "task.retry_scheduled": { icon: AlertTriangle, tone: "warn", label: "安排重试" },
};

const EVENT_DOT: Record<Tone, string> = {
  neutral: "border-line-strong bg-surface-2 text-muted",
  info: "border-info/30 bg-info/10 text-info",
  accent: "border-accent/30 bg-accent/10 text-accent",
  violet: "border-violet/30 bg-violet/10 text-violet",
  ok: "border-ok/30 bg-ok/10 text-ok",
  err: "border-err/30 bg-err/10 text-err",
  warn: "border-warn/30 bg-warn/10 text-warn",
};

type Usage = {
  model?: string; provider?: string; durationMs?: number;
  inputTokens?: number; outputTokens?: number;
};

export function TaskDetailPage({ id }: { id: string }) {
  const [detail, setDetail] = useState<TaskDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [checkRun, setCheckRun] = useState<CheckRunStatus | null>(null);
  const [checkRunDegraded, setCheckRunDegraded] = useState(false);
  const [rerunning, setRerunning] = useState(false);
  const [canceling, setCanceling] = useState(false);
  const loadVersion = useRef(0);
  const toast = useToast();

  /** 失败/已取消任务重新入队。 */
  const rerun = async () => {
    setRerunning(true);
    try {
      const result = await rerunTasks([id]);
      toast.success(
        result.skipped > 0
          ? `重新入队 ${result.rerun} 个，跳过非终态 ${result.skipped} 个`
          : `已重新入队 ${result.rerun} 个任务`,
      );
      await load();
    } catch (err) {
      toast.error(`重新入队失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setRerunning(false);
    }
  };

  /** 手动取消运行中/排队/重试等待的任务。 */
  const cancel = async () => {
    if (!window.confirm("确定要取消该任务吗？运行中的任务将被中断，排队/等待重试的任务将移出队列。")) return;
    setCanceling(true);
    try {
      const result = await cancelTasks([id]);
      toast.success(
        result.skipped > 0
          ? `已取消 ${result.canceled} 个，跳过非活跃 ${result.skipped} 个`
          : "已取消任务",
      );
      await load();
    } catch (err) {
      toast.error(`取消失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setCanceling(false);
    }
  };

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(true);
    setError(null);
    // Invalidate the previous poll while a refresh/rerun fetch is in flight.
    setDetail(null);
    try {
      const result = await fetchTaskDetail(id);
      if (version === loadVersion.current) setDetail(result);
    } catch (err) {
      if (version === loadVersion.current) {
        setError(err instanceof Error ? err.message : "failed to load task");
      }
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void load();
    return () => { loadVersion.current += 1; };
  }, [load]);

  // Scheduler cleanup is asynchronous: a terminal task can still have a pending
  // Check Run. Poll serially until both are terminal, including degraded reads.
  useEffect(() => {
    setCheckRun(null);
    setCheckRunDegraded(false);
    if (!detail || detail.id !== id) return;
    const hasCheckRun = (detail.publications ?? []).some(
      (pub) => pub.channel === "check_run",
    );
    if (!hasCheckRun) return;
    const isTerminal = detail.status === "completed" || detail.status === "failed" || detail.status === "canceled";
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      let completed = false;
      try {
        const result = await fetchTaskCheckRun(id);
        if (disposed) return;
        const run = result.present ? result.checkRun ?? null : null;
        setCheckRun(run);
        setCheckRunDegraded(Boolean(result.degraded));
        completed = run?.status === "completed" && !result.degraded;
      } catch {
        if (disposed) return;
        setCheckRunDegraded(true);
      }
      if (!disposed && !(isTerminal && completed)) {
        timer = setTimeout(() => { void poll(); }, 5000);
      }
    };
    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [detail, id]);

  const backButton = (
    <Button
      variant="ghost"
      size="sm"
      className="self-start"
      onClick={() => navigate("/tasks")}
    >
      ← 返回任务列表
    </Button>
  );

  if (error) {
    return (
      <div className="flex flex-col gap-4">
        {backButton}
        <ErrorPanel error={error} onRetry={load} />
      </div>
    );
  }

  if (loading || !detail) {
    return (
      <div className="flex flex-col gap-4">
        {backButton}
        <LoadingRows rows={5} />
      </div>
    );
  }

  const payload = (detail.payload && typeof detail.payload === "object"
    ? detail.payload
    : {}) as Record<string, unknown>;
  const repo = typeof payload.repositoryFullName === "string" ? payload.repositoryFullName : "—";
  const usage = usageOf(detail);
  const attempts = [...detail.attempts].reverse();
  const canRerun = detail.status === "failed" || detail.status === "canceled";
  const canCancel = CANCELABLE_STATUS.has(detail.status);

  return (
    <div className="flex flex-col gap-5">
      {backButton}

      <Card>
        <CardBody className="flex flex-wrap items-start justify-between gap-4 p-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <TypeChip type={detail.taskType} />
              <span className="truncate text-lg font-semibold tracking-tight text-text">
                {repo}
              </span>
              <span className="font-mono text-lg font-semibold text-text">
                #{detail.subjectNumber ?? "—"}
              </span>
              <StatusPill status={detail.status} />
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
              <MonoTag>{detail.policyVersion}</MonoTag>
              <span className="text-faint">·</span>
              <span>{timeAgo(detail.updatedAt)}</span>
            </div>
          </div>
          {canRerun || canCancel ? (
            <div className="flex flex-wrap items-center gap-2">
              {canRerun ? (
                <Button
                  variant="primary"
                  onClick={rerun}
                  disabled={rerunning || canceling}
                >
                  {rerunning ? "入队中…" : "重新入队"}
                </Button>
              ) : null}
              {canCancel ? (
                <Button
                  variant="danger"
                  onClick={cancel}
                  disabled={canceling || rerunning}
                >
                  {canceling ? "取消中…" : "取消任务"}
                </Button>
              ) : null}
            </div>
          ) : null}
        </CardBody>
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>任务信息</CardTitle>
          </CardHeader>
          <CardBody>
            <dl className="grid grid-cols-[84px_minmax(0,1fr)] gap-x-3 gap-y-2.5 text-[13px]">
              <dt className="text-faint">任务类型</dt>
              <dd className="text-text">{detail.taskType}</dd>
              <dt className="text-faint">仓库</dt>
              <dd className="font-mono break-all text-text">{repo}</dd>
              <dt className="text-faint">对象</dt>
              <dd className="font-mono text-text">#{detail.subjectNumber ?? "—"}</dd>
              <dt className="text-faint">策略版本</dt>
              <dd className="font-mono break-all text-text">{detail.policyVersion}</dd>
              <dt className="text-faint">尝试</dt>
              <dd className="font-mono text-text">{detail.attemptCount}/{detail.maxAttempts}</dd>
              {detail.lastErrorCategory ? (
                <>
                  <dt className="text-faint">最后错误</dt>
                  <dd>
                    <Badge tone="err" className="rounded-md font-mono">
                      {detail.lastErrorCategory}
                    </Badge>
                    <p className="mt-1.5 max-w-md text-xs leading-relaxed text-faint">
                      {explainError(detail.lastErrorCategory)}
                    </p>
                  </dd>
                </>
              ) : null}
              <dt className="text-faint">创建时间</dt>
              <dd className="font-mono text-xs text-muted">{fmtTime(detail.createdAt)}</dd>
              <dt className="text-faint">更新时间</dt>
              <dd className="font-mono text-xs text-muted">{fmtTime(detail.updatedAt)}</dd>
            </dl>
          </CardBody>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>模型用量</CardTitle>
          </CardHeader>
          <CardBody>
            {usage ? (
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <MiniStat value={`${usage.model ?? "—"}`} label="模型" accent />
                <MiniStat value={fmtMs(usage.durationMs)} label="耗时" accent />
                <MiniStat value={String(usage.inputTokens ?? "—")} label="输入 tokens" />
                <MiniStat value={String(usage.outputTokens ?? "—")} label="输出 tokens" />
                <MiniStat value={usage.provider ?? "—"} label="Provider" />
              </div>
            ) : (
              <p className="text-xs text-faint">暂无模型调用记录</p>
            )}
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>生命周期</CardTitle>
          <span className="text-xs text-faint">{detail.timeline.length} 事件</span>
        </CardHeader>
        <CardBody>
          {detail.timeline.length === 0 ? (
            <p className="text-xs text-faint">暂无事件</p>
          ) : (
            <ol className="relative ml-2 flex flex-col">
              {detail.timeline.map((event, index) => {
                const meta = EVENT_META[event.eventType] ?? { icon: Clock, tone: "info" as Tone, label: event.eventType };
                const Icon = meta.icon;
                const data = event.data as Record<string, unknown>;
                const isUsage = event.eventType === "task.analysis_usage";
                return (
                  <li
                    key={index}
                    className="relative pb-4 pl-7 last:pb-0 [&:not(:last-child)]:before:absolute [&:not(:last-child)]:before:top-5 [&:not(:last-child)]:before:bottom-0 [&:not(:last-child)]:before:left-[9.5px] [&:not(:last-child)]:before:w-px [&:not(:last-child)]:before:bg-line"
                  >
                    <span
                      className={cn(
                        "absolute top-0 left-0 flex size-5 items-center justify-center rounded-full border",
                        EVENT_DOT[meta.tone] ?? EVENT_DOT.neutral,
                      )}
                    >
                      <Icon size={11} />
                    </span>
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                      <span className="flex flex-wrap items-center gap-2 text-[13px]">
                        <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-text">
                          {event.eventType}
                        </code>
                        <span className="text-xs text-muted">{meta.label}</span>
                      </span>
                      <span className="font-mono text-[11px] text-faint">
                        {fmtTime(event.createdAt)}
                      </span>
                    </div>
                    {isUsage ? (
                      <div className="mt-1 font-mono text-[11px] leading-relaxed break-all text-muted">
                        {`model=${data.model}  provider=${data.provider}  ·  ${String(data.inputTokens ?? "-")} in / ${String(data.outputTokens ?? "-")} out  ·  ${fmtMs(typeof data.durationMs === "number" ? data.durationMs : undefined)}`}
                      </div>
                    ) : (
                      <div className="mt-1 font-mono text-[11px] leading-relaxed break-all text-faint">
                        {JSON.stringify(data)}
                      </div>
                    )}
                  </li>
                );
              })}
            </ol>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>发布与外部对象</CardTitle>
          <span className="text-xs text-faint">{detail.publications?.length ?? 0} 条</span>
        </CardHeader>
        <CardBody>
          {(detail.publications ?? []).some((pub) => pub.channel === "check_run") ? (
            <div className="mb-3 flex flex-wrap items-center gap-2 text-xs">
              <span className="text-faint">Check Run 实时状态：</span>
              {checkRun ? (
                <>
                  <Badge tone={checkRunTone(checkRun)} dot>
                    {checkRunStatusText(checkRun)}
                  </Badge>
                  {checkRun.htmlUrl ? (
                    <a
                      href={checkRun.htmlUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="font-medium text-accent underline-offset-2 hover:underline"
                    >
                      在 GitHub 查看 ↗
                    </a>
                  ) : null}
                </>
              ) : checkRunDegraded ? (
                <Badge tone="neutral">状态获取失败（GitHub 不可达或未配置）</Badge>
              ) : (
                <Badge tone="neutral" dot>查询中…</Badge>
              )}
            </div>
          ) : null}
          {detail.publications && detail.publications.length > 0 ? (
            <div className="rd-scroll overflow-x-auto rounded-lg border border-line">
              <table className="w-full border-collapse text-left text-[13px]">
                <thead>
                  <tr className="border-b border-line text-[11px] tracking-wider text-faint uppercase">
                    <th className="px-3 py-2 font-medium">渠道</th>
                    <th className="px-3 py-2 font-medium">外部 ID</th>
                    <th className="px-3 py-2 font-medium">时间</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.publications.map((pub, index) => {
                    const channelLabel = publicationChannelLabel(pub.channel);
                    const link = publicationLink(pub, payload);
                    return (
                      <tr key={index} className="border-b border-line/70 last:border-0">
                        <td className="px-3 py-2">
                          <Badge tone={pub.channel === "check_run" ? "ok" : "neutral"} className="rounded-md">
                            {channelLabel}
                          </Badge>
                        </td>
                        <td className="px-3 py-2 font-mono text-xs">
                          {link ? (
                            <a
                              href={link}
                              target="_blank"
                              rel="noreferrer"
                              className="text-accent underline-offset-2 hover:underline"
                            >
                              {pub.externalObjectId ?? "—"} ↗
                            </a>
                          ) : (
                            <span className="text-text">{pub.externalObjectId ?? "—"}</span>
                          )}
                        </td>
                        <td className="px-3 py-2 font-mono text-xs text-muted">
                          {fmtTime(pub.createdAt)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-xs text-faint">暂无发布记录（任务尚未发布评论/Review/Check Run）</p>
          )}
          <p className="mt-3 text-xs leading-relaxed text-faint">
            Check Run 会出现在 GitHub PR 页面的 Checks 区域，展示 AI 审查从「进行中」到「完成」的状态。
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Attempts</CardTitle>
          <span className="text-xs text-faint">{detail.attempts.length} 次</span>
        </CardHeader>
        {detail.attempts.length === 0 ? (
          <CardBody>
            <p className="text-xs text-faint">暂无 attempt</p>
          </CardBody>
        ) : (
          <div className="rd-scroll overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11px] tracking-wider text-faint uppercase">
                  <th className="px-4 py-2.5 font-medium">#</th>
                  <th className="px-3 py-2.5 font-medium">Worker</th>
                  <th className="px-3 py-2.5 font-medium">开始</th>
                  <th className="px-3 py-2.5 font-medium">结束</th>
                  <th className="px-3 py-2.5 font-medium">耗时</th>
                  <th className="px-4 py-2.5 font-medium">错误</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((attempt) => (
                  <tr key={attempt.attemptNumber} className="border-b border-line/70 last:border-0">
                    <td className="px-4 py-2.5 font-mono text-xs text-text">
                      {attempt.attemptNumber}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs text-text">
                      {attempt.workerId}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap text-muted">
                      {fmtTime(attempt.startedAt)}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap text-muted">
                      {attempt.finishedAt ? fmtTime(attempt.finishedAt) : "—"}
                    </td>
                    <td className="px-3 py-2.5 font-mono text-xs text-muted">
                      {compact(attempt.startedAt, attempt.finishedAt)}
                    </td>
                    <td className="px-4 py-2.5">
                      {attempt.errorCategory ? (
                        <div>
                          <Badge tone="err" className="rounded-md font-mono">
                            {attempt.errorCategory}
                          </Badge>
                          {explainError(attempt.errorCategory) !== attempt.errorCategory.trim() ? (
                            <p className="mt-1.5 max-w-md text-xs leading-relaxed text-faint">
                              {explainError(attempt.errorCategory)}
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <span className="text-faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function publicationChannelLabel(channel: string): string {
  switch (channel) {
    case "check_run":
      return "Check Run";
    case "github_issue_comment":
      return "评论";
    case "github_pull_request_review":
      return "PR Review";
    default:
      return channel;
  }
}

function checkRunTone(run: CheckRunStatus): Tone {
  if (run.status === "completed") {
    if (run.conclusion === "success") return "ok";
    if (run.conclusion === "failure") return "err";
    return "neutral";
  }
  return "warn";
}

function checkRunStatusText(run: CheckRunStatus): string {
  if (run.status === "completed") {
    const conclusion =
      run.conclusion === "success"
        ? "成功"
        : run.conclusion === "failure"
          ? "失败"
          : (run.conclusion ?? "完成");
    return `已完成 · ${conclusion}`;
  }
  if (run.status === "in_progress") return "进行中…";
  return "排队中…";
}

function publicationLink(
  pub: { channel: string; externalObjectId: string | null },
  payload: Record<string, unknown>,
): string | null {
  const repo =
    typeof payload.repositoryFullName === "string"
      ? payload.repositoryFullName
      : null;
  if (!repo) return null;
  if (pub.channel === "check_run") {
    // Check Run 由 GitHub 生成，指向 PR 的 Checks 区域。
    const number = typeof payload.subjectNumber === "number" ? payload.subjectNumber : null;
    return number
      ? `https://github.com/${repo}/pull/${number}/checks`
      : `https://github.com/${repo}`;
  }
  if (pub.channel === "github_issue_comment" && pub.externalObjectId) {
    return `https://github.com/${repo}/issues/${String(payload.subjectNumber ?? 0)}#issuecomment-${pub.externalObjectId}`;
  }
  if (pub.channel === "github_pull_request_review" && pub.externalObjectId) {
    return `https://github.com/${repo}/pull/${String(payload.subjectNumber ?? 0)}#pullrequestreview-${pub.externalObjectId}`;
  }
  return null;
}

function MiniStat(props: { value: string; label: string; accent?: boolean }) {
  return (
    <div className="rounded-lg border border-line bg-surface-2 px-3 py-2.5">
      <div
        className={cn(
          "truncate font-mono text-[15px] font-semibold tracking-tight",
          props.accent ? "text-accent" : "text-text",
        )}
        title={props.value}
      >
        {props.value}
      </div>
      <div className="mt-0.5 text-[11px] text-faint">{props.label}</div>
    </div>
  );
}

function usageOf(detail: TaskDetail): Usage | null {
  const evt = detail.timeline.find((e) => e.eventType === "task.analysis_usage");
  if (!evt) return null;
  const d = evt.data as Record<string, unknown>;
  return {
    model: typeof d.model === "string" ? d.model : undefined,
    provider: typeof d.provider === "string" ? d.provider : undefined,
    durationMs: typeof d.durationMs === "number" ? d.durationMs : undefined,
    inputTokens: typeof d.inputTokens === "number" ? d.inputTokens : undefined,
    outputTokens: typeof d.outputTokens === "number" ? d.outputTokens : undefined,
  };
}

function fmtMs(ms: number | undefined): string {
  if (ms === undefined) return "—";
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function compact(start: string, end: string | null): string {
  if (!end) return "—";
  const s = new Date(start).getTime();
  const e = new Date(end).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) return "—";
  const diff = e - s;
  if (diff < 0) return "—";
  if (diff < 1000) return `${diff}ms`;
  return `${(diff / 1000).toFixed(1)}s`;
}