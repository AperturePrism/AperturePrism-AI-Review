import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyUpdate,
  fetchRollbackPlan,
  fetchUpdateProgress,
  fetchUpdateStatus,
  rollbackUpdate,
  type RollbackMode,
  type RollbackPlanState,
  type UpdateHistoryEntry,
  type UpdateProgress,
  type UpdateStatus,
} from "../lib/api";
import { ArrowPathIcon, RefreshIcon } from "./icons";
import { fmtTime } from "./ui";
import { useToast } from "./Toast";
import { ReleasePicker } from "./ReleasePicker";
import { friendlyNetworkMessage, isTransientUnavailable } from "../lib/network-error";

type LogLine = { level: string; message: string };
type UpdatePhase = "idle" | "applying" | "verifying" | "success" | "failed" | "timeout";
interface UpdateAttempt {
  id?: string;
  key?: string;
  target: string | null;
  startedAt: number;
  baseline: Set<string>;
}

const POLL_INTERVAL_MS = 3_000;
const VERIFY_TIMEOUT_MS = 3 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
// 更新确认成功后刷新仓库元数据：api 可能刚被重建还没就绪，静默重试的间隔。
const STATUS_RETRY_MS = 2_000;
const PRERELEASE_STORAGE_KEY = "apertureprism.update.prerelease";
// 允许 -beta/-rc 预发布后缀，否则灰度版本会被当成未知版本。
const VERSION_TAG = /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const version = (value: string | null | undefined) =>
  value && VERSION_TAG.test(value) ? value.replace(/^v/, "") : null;
const entryKey = (entry: UpdateHistoryEntry) =>
  entry.id ?? `${entry.at}|${entry.from}|${entry.to}`;
const isActive = (entry: UpdateHistoryEntry) =>
  entry.status === "running" || entry.status === "pending";

/** 更新阶段的顺序与展示名（与 update.sh 的 stage 标记对应）。 */
const STAGES = ["backup", "pull", "migrate", "up", "health", "api", "done"] as const;
const STAGE_LABELS: Record<string, string> = {
  backup: "备份配置",
  pull: "拉取镜像",
  migrate: "数据库迁移",
  up: "重建容器",
  health: "健康检查",
  api: "重启 API 容器",
  done: "脚本执行完成，等待版本确认",
};
const STAGE_INDEX: Record<string, number> = Object.fromEntries(
  STAGES.map((s, i) => [s, i]),
);

/** 更新历史里 reason 的人话；没有收录的原样显示。 */
const HISTORY_REASON_LABELS: Record<string, string> = {
  auto_rollback_refused: "健康检查失败，旧版本无法在保留数据的前提下接管，已保留现场",
  rollback_smoke_failed: "回滚后冒烟检查失败，旧版本读写不了当前数据库",
  rollback_smoke_skipped: "旧版本不支持冒烟检查，这次回滚只做了就绪检查，请自行确认数据读写正常",
  rollback_health_failed: "回滚后健康检查失败",
  health_check_failed_rolled_back: "健康检查失败，已自动切回旧版本",
  rollback_failed: "自动回滚失败，需要人工处理",
};
/** 这些结果意味着服务可能停在半更新状态，需要人尽快决定是否恢复备份。 */
const NEEDS_DECISION_REASONS = new Set(["auto_rollback_refused", "rollback_smoke_failed", "rollback_health_failed", "rollback_failed"]);

/** 回滚检查结果的 reason → 人话（未通过检查时必须把原因显示出来）。 */
const ROLLBACK_REASON_LABELS: Record<string, string> = {
  schema_compatible: "数据库可以保留：旧版本不认识的迁移都只是新增内容，旧版本会忽略",
  schema_incompatible: "数据库里有旧版本不认识、并且改动了已有表结构的迁移，直接切旧版本会出错",
  target_too_old: "这个版本太早，没有迁移声明，不能保留数据回滚，只能恢复备份",
  target_schema_unknown: "旧镜像没有声明迁移清单，无法确认 schema 兼容",
  target_missing: "没有可回滚的目标版本",
  backup_restore: "可用备份恢复",
  backup_missing: "没有可用的备份文件",
  invalid_mode: "回滚模式无效",
  planner_missing: "缺少回滚决策模块",
  planner_failed: "回滚决策模块执行失败",
};

function planReason(plan: RollbackPlanState["plans"][RollbackMode] | undefined): string {
  if (!plan) return "回滚检查结果不可用";
  return plan.warnings[0] ?? ROLLBACK_REASON_LABELS[plan.reason] ?? plan.reason;
}

/** 在线更新：脚本完成不等于新版本已运行，必须另行读取运行版本确认。 */
export function UpdatePanel() {
  const toast = useToast();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [metadataFresh, setMetadataFresh] = useState(false);
  const [includePrerelease, setIncludePrerelease] = useState(() => {
    try {
      return localStorage.getItem(PRERELEASE_STORAGE_KEY) === "true";
    } catch {
      return false;
    }
  });
  const [history, setHistory] = useState<UpdateHistoryEntry[]>([]);
  const [currentVersion, setCurrentVersion] = useState<string | null>(null);
  const [serverBusy, setServerBusy] = useState<boolean | undefined>();
  const [progressReady, setProgressReady] = useState(false);
  const [checking, setChecking] = useState(false);
  const [phase, setPhase] = useState<UpdatePhase>("idle");
  const [message, setMessage] = useState("");
  const [verification, setVerification] = useState<UpdateAttempt | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [stage, setStage] = useState<number>(-1);
  const [stageLabel, setStageLabel] = useState("");
  const [logsOpen, setLogsOpen] = useState(false);
  const mounted = useRef(false);
  const prereleaseRef = useRef(includePrerelease);
  const attemptRef = useRef<UpdateAttempt | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const statusRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const checkRequest = useRef<AbortController | null>(null);
  const applyRequest = useRef<AbortController | null>(null);
  const planRequest = useRef<AbortController | null>(null);
  const rollbackRequest = useRef<AbortController | null>(null);
  const streamReader = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const [rollbackPlan, setRollbackPlan] = useState<RollbackPlanState | null>(null);
  const [rollbackPlanError, setRollbackPlanError] = useState<string | null>(null);
  const [pendingMode, setPendingMode] = useState<RollbackMode | null>(null);
  const [rollbackRunning, setRollbackRunning] = useState(false);
  const [rollbackNotice, setRollbackNotice] = useState("");

  const observeProgress = useCallback((progress: UpdateProgress) => {
    setHistory(progress.items);
    setCurrentVersion(progress.currentVersion ?? null);
    setServerBusy(progress.inProgress);
    setProgressReady(true);
  }, []);

  const refreshStatus = useCallback(async (options: { silent?: boolean } = {}, retriesLeft = 2) => {
    statusRequest.current?.abort();
    if (statusRetryTimer.current) {
      clearTimeout(statusRetryTimer.current);
      statusRetryTimer.current = null;
    }
    const controller = new AbortController();
    statusRequest.current = controller;
    try {
      const next = await fetchUpdateStatus(controller.signal, prereleaseRef.current);
      if (!mounted.current || controller.signal.aborted) return;
      setStatus(next);
      setMetadataFresh(true);
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return;
      setMetadataFresh(false);
      if (isTransientUnavailable(err)) {
        // 在线更新时 api/web 容器会被重建：页面没有离开，但请求会短暂失败。
        // 不把浏览器原始的 "Failed to fetch / network error" 当成网络故障弹红字。
        if (options.silent && retriesLeft > 0) {
          statusRetryTimer.current = setTimeout(() => {
            if (mounted.current) void refreshStatus(options, retriesLeft - 1);
          }, STATUS_RETRY_MS);
        } else if (options.silent || retriesLeft === 0) {
          toast.info("服务暂时不可达，可能正在重启；请稍后点“检查更新”重试");
        } else {
          toast.info("服务暂时不可达，可能正在重启；请稍候再试");
        }
        return;
      }
      toast.error(friendlyNetworkMessage(err, "检查更新失败"));
    }
  }, [toast]);

  const startVerification = useCallback((attempt: UpdateAttempt) => {
    attemptRef.current = attempt;
    setPhase("verifying");
    setMessage("正在确认运行版本，请勿重复更新；连接中断或脚本结束不代表更新成功。");
    setVerification({ ...attempt });
  }, []);

  const check = useCallback(async () => {
    checkRequest.current?.abort();
    const controller = new AbortController();
    checkRequest.current = controller;
    setChecking(true);
    // 仓库查询可能很慢；进度恢复不等待仓库，也不在确认轮询中查仓库。
    await Promise.all([
      refreshStatus(),
      (async () => {
        try {
          const progress = await fetchUpdateProgress(controller.signal);
          if (!mounted.current || controller.signal.aborted) return;
          observeProgress(progress);
          const active = progress.items.find(isActive);
          const retained = attemptRef.current;
          if (retained) {
            startVerification(retained);
          } else if (active || progress.inProgress === true) {
            startVerification({
              ...(active ? { id: active.id, key: entryKey(active) } : {}),
              target: active?.to ?? null,
              startedAt: Date.now(),
              baseline: new Set(progress.items.map(entryKey)),
            });
          }
        } catch (err) {
          if (!mounted.current || controller.signal.aborted) return;
          setProgressReady(false);
          toast.error(friendlyNetworkMessage(err, "读取更新进度失败，请手动检查", "服务暂时不可达，可能正在重启；请稍后重试"));
        }
      })(),
    ]);
    if (mounted.current && !controller.signal.aborted) setChecking(false);
  }, [observeProgress, refreshStatus, startVerification, toast]);

  const togglePrerelease = () => {
    const next = !prereleaseRef.current;
    prereleaseRef.current = next;
    setIncludePrerelease(next);
    try {
      localStorage.setItem(PRERELEASE_STORAGE_KEY, String(next));
    } catch {
      // 隐私模式下仍允许当前会话切换，只是不持久化。
    }
    setMetadataFresh(false);
    void check();
  };

  useEffect(() => {
    mounted.current = true;
    void check();
    return () => {
      mounted.current = false;
      statusRequest.current?.abort();
      checkRequest.current?.abort();
      applyRequest.current?.abort();
      planRequest.current?.abort();
      rollbackRequest.current?.abort();
      if (statusRetryTimer.current) {
        clearTimeout(statusRetryTimer.current);
        statusRetryTimer.current = null;
      }
      void streamReader.current?.cancel().catch(() => undefined);
    };
  }, [check]);

  useEffect(() => {
    if (!verification) return;
    const attempt = { ...verification };
    attemptRef.current = attempt;
    const deadline = Date.now() + VERIFY_TIMEOUT_MS;
    let stopped = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;
    let requestTimer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;

    const timeout = () => {
      if (stopped || !mounted.current) return;
      stopped = true;
      request?.abort();
      setPhase("timeout");
      setMessage("等待运行版本确认超时，尚未确认更新成功。请手动确认更新并检查服务与日志；不要重复触发更新。");
      setVerification(null);
    };
    const deadlineTimer = setTimeout(timeout, VERIFY_TIMEOUT_MS);

    const poll = async () => {
      request = new AbortController();
      requestTimer = setTimeout(() => request?.abort(), REQUEST_TIMEOUT_MS);
      try {
        const progress = await fetchUpdateProgress(request.signal);
        if (stopped || !mounted.current) return;
        if (Date.now() >= deadline) { timeout(); return; }
        observeProgress(progress);
        // 有 started.id 时只认该次更新；否则不拿旧的同版本历史冒充本次结果。
        let entry = progress.items.find((item) =>
          attempt.id ? item.id === attempt.id : attempt.key ? entryKey(item) === attempt.key : false,
        );
        if (!attempt.id && !attempt.key) {
          entry = progress.items.find((item) =>
            (isActive(item) && attempt.target === null) ||
            (!attempt.baseline.has(entryKey(item)) &&
              Date.parse(item.at) >= attempt.startedAt &&
              version(item.to) !== null && version(item.to) === version(attempt.target)),
          );
          if (entry) {
            attempt.id = entry.id;
            attempt.key = entryKey(entry);
            attempt.target ??= entry.to;
          }
        }
        if (entry?.status === "failed") {
          stopped = true;
          attemptRef.current = null;
          const reason = `更新失败：${entry.reason ?? "unknown"}`;
          setPhase("failed");
          setMessage(`${reason}。请检查日志并手动检查服务状态。`);
          setVerification(null);
          toast.error(reason);
          return;
        }
        const runtimeMatches = version(attempt.target) !== null &&
          version(progress.currentVersion) === version(attempt.target);
        const matchingAttempt = (!attempt.id && !attempt.key) ||
          Boolean(entry && version(entry.to) === version(attempt.target));
        // 两个进度字段都必须存在。旧 API 的 ok 或 SSE done.ok 不是运行版本证明。
        if (runtimeMatches && typeof progress.inProgress === "boolean" && matchingAttempt &&
          (entry?.status === "success" ||
            (progress.inProgress === false && !progress.items.some(isActive)))) {
          stopped = true;
          attemptRef.current = null;
          setPhase("success");
          setMetadataFresh(false);
          setMessage(`已确认运行版本：${progress.currentVersion}。更新成功。`);
          setVerification(null);
          toast.success(`已确认运行版本：${progress.currentVersion}`);
          // 不自动刷新：保留日志，并且只在运行版本确认后再刷新仓库状态。
          // 此时 api 可能刚被重建还没就绪：静默重试，不弹英文报错。
          void refreshStatus({ silent: true });
          return;
        }
        setMessage(typeof progress.currentVersion !== "string" || typeof progress.inProgress !== "boolean"
          ? "服务尚未提供完整的运行版本确认信息，不能判定更新成功；请稍后手动检查。"
          : `正在确认运行版本：目标 ${attempt.target ?? "未知"}，当前 ${progress.currentVersion}。请勿重复更新。`);
      } catch {
        if (stopped || !mounted.current) return;
        setMessage("服务暂时不可达，可能正在重启，正在重试确认运行版本；尚未确认更新成功。");
      } finally {
        clearTimeout(requestTimer);
        if (!stopped && mounted.current) pollTimer = setTimeout(() => void poll(), POLL_INTERVAL_MS);
      }
    };
    void poll();
    return () => {
      stopped = true;
      clearTimeout(pollTimer);
      clearTimeout(requestTimer);
      clearTimeout(deadlineTimer);
      request?.abort();
    };
  }, [verification, observeProgress, refreshStatus, toast]);

  const runtimeVersion = currentVersion ?? status?.current.version;
  const authoritative = metadataFresh && status?.latest.source === "ghcr.io" &&
    status.latest.stale === false && !status.degraded &&
    version(status.latest.version) !== null && version(runtimeVersion) !== null &&
    Boolean(status.latest.digest) && status.latest.tags.includes(status.latest.version ?? "") &&
    typeof status.updateAvailable === "boolean";
  const updating = phase === "applying" || phase === "verifying";
  const inProgress = serverBusy ?? status?.inProgress ?? false;

  /** explicit 为用户在版本列表中指定的版本；缺省则更新到已确认的最新版。 */
  const update = async (explicit?: string) => {
    const target = explicit ?? status?.latest.version;
    if (!target || attemptRef.current || updating || inProgress || !progressReady || phase === "timeout") return;
    if (!explicit && (!authoritative || !status?.updateAvailable)) return;
    const attempt: UpdateAttempt = {
      target,
      startedAt: Date.now(),
      baseline: new Set(history.map(entryKey)),
    };
    attemptRef.current = attempt;
    statusRequest.current?.abort();
    const controller = new AbortController();
    applyRequest.current = controller;
    setLogs([]);
    setStage(-1);
    setStageLabel("");
    setLogsOpen(false);
    setMessage("");
    setPhase("applying");
    let streamStarted = false;
    let failure: string | null = null;
    try {
      // 使用检查时的精确 semver tag，绝不把可变 latest 交给更新脚本。
      const body = await applyUpdate(target, true, controller.signal);
      if (!mounted.current || controller.signal.aborted) {
        void body?.cancel().catch(() => undefined);
        return;
      }
      if (body) {
        streamStarted = true;
        const reader = body.getReader();
        streamReader.current = reader;
        const decoder = new TextDecoder();
        let buffer = "";
        const handleEvent = (raw: string) => {
          const lines = raw.split(/\r?\n/);
          const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
          const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).join("\n");
          let parsed: Record<string, unknown>;
          try {
            const value: unknown = JSON.parse(data);
            if (!value || typeof value !== "object" || Array.isArray(value)) return false;
            parsed = value as Record<string, unknown>;
          } catch { return false; }
          if (event === "started" && typeof parsed.id === "string" && version(String(parsed.target)) === version(target)) {
            attempt.id = parsed.id;
          } else if (event === "log") {
            setLogs((prev) => [...prev, { level: String(parsed.level ?? "info"), message: String(parsed.message ?? "") }]);
          } else if (event === "stage") {
            const s = String(parsed.stage ?? "");
            const idx = STAGE_INDEX[s] ?? -1;
            if (idx >= 0) {
              setStage(idx);
              setStageLabel(s === "done" ? STAGE_LABELS.done ?? "" : String(parsed.message ?? STAGE_LABELS[s] ?? s));
            }
          } else if (event === "done") {
            if (parsed.ok === false) failure = String(parsed.reason ?? "unknown");
            return true;
          }
          return false;
        };
        try {
          let terminal = false;
          while (!terminal) {
            const { value, done } = await reader.read();
            if (!mounted.current || controller.signal.aborted) return;
            buffer += decoder.decode(value, { stream: !done });
            let boundary: RegExpExecArray | null;
            while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
              const raw = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              if (handleEvent(raw)) { terminal = true; break; }
            }
            if (done) {
              if (buffer.trim() && !terminal) handleEvent(buffer);
              break;
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined);
          reader.releaseLock();
          if (streamReader.current === reader) streamReader.current = null;
        }
      }
      if (failure !== null) {
        attemptRef.current = null;
        setPhase("failed");
        setMessage(`更新失败：${failure}。请检查日志并手动检查服务状态。`);
        toast.error(`更新失败：${failure}`);
      } else {
        startVerification(attempt);
      }
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return;
      if (streamStarted) {
        toast.info("更新连接已中断，正在确认运行版本；尚未确认更新成功。");
        startVerification(attempt);
      } else if (isTransientUnavailable(err)) {
        // 可能是服务正在重启、请求根本没送到；也可能请求已受理但响应在重启时断开。
        // 不能断言"更新失败"，提示用户稍后检查；若更新真的已开始，检查会自动接管确认流程。
        attemptRef.current = null;
        const reason = "服务暂时不可达（可能正在重启）；更新结果尚未确认，请稍后点“检查更新”查看状态。";
        setPhase("failed");
        setMessage(reason);
        toast.info(reason);
      } else {
        attemptRef.current = null;
        const reason = friendlyNetworkMessage(err, "更新失败");
        setPhase("failed");
        setMessage(reason);
        toast.error(reason);
      }
    }
  };

  const currentStageIdx = Math.max(stage, 0);
  const progressPct = Math.round(((currentStageIdx + 1) / STAGES.length) * 100);

  /** 上一个版本来自更新历史：回滚默认切回它。 */
  const previousVersion =
    history.map((entry) => entry.from).find((tag) => version(tag) !== null) ?? null;
  const compatiblePlan = rollbackPlan?.plans.compatible;
  const restorePlan = rollbackPlan?.plans.restore;
  const latestEntry = history[0];
  const latestNeedsDecision =
    latestEntry && latestEntry.status === "failed" && NEEDS_DECISION_REASONS.has(latestEntry.reason ?? "")
      ? latestEntry
      : null;
  const rollbackBlocked = rollbackRunning || updating || inProgress || checking;
  const canRollbackCompatible =
    Boolean(previousVersion) && compatiblePlan?.allowed === true && !rollbackBlocked;
  const canRestore =
    Boolean(previousVersion) && restorePlan?.allowed === true && !rollbackBlocked;

  const loadRollbackPlan = useCallback(async () => {
    planRequest.current?.abort();
    const controller = new AbortController();
    planRequest.current = controller;
    try {
      const next = await fetchRollbackPlan(previousVersion, controller.signal);
      if (!mounted.current || controller.signal.aborted) return;
      setRollbackPlan(next);
      setRollbackPlanError(null);
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return;
      setRollbackPlan(null);
      setRollbackPlanError(friendlyNetworkMessage(err, "读取回滚检查结果失败"));
    }
  }, [previousVersion]);

  useEffect(() => {
    // 未拿到历史就没有「旧版本」，检查结果也就没有意义。
    if (!progressReady) return;
    void loadRollbackPlan();
  }, [progressReady, loadRollbackPlan]);

  /** 兼容回滚只切镜像；恢复备份会覆盖数据库。两者都必须二次确认。 */
  const rollback = async (mode: RollbackMode) => {
    if (rollbackBlocked) return;
    const allowed = mode === "restore" ? canRestore : canRollbackCompatible;
    if (!allowed) return;
    planRequest.current?.abort();
    const controller = new AbortController();
    rollbackRequest.current = controller;
    setPendingMode(null);
    setRollbackRunning(true);
    setRollbackNotice("");
    setLogs([]);
    setStageLabel("");
    setLogsOpen(false);
    let failure: string | null = null;
    try {
      const body = await rollbackUpdate(mode, previousVersion, controller.signal);
      if (!mounted.current || controller.signal.aborted) {
        void body?.cancel().catch(() => undefined);
        return;
      }
      if (body) {
        const reader = body.getReader();
        streamReader.current = reader;
        const decoder = new TextDecoder();
        let buffer = "";
        const handleEvent = (raw: string) => {
          const lines = raw.split(/\r?\n/);
          const event = lines.find((line) => line.startsWith("event:"))?.slice(6).trim();
          const data = lines
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .join("\n");
          let parsed: Record<string, unknown>;
          try {
            const value: unknown = JSON.parse(data);
            if (!value || typeof value !== "object" || Array.isArray(value)) return false;
            parsed = value as Record<string, unknown>;
          } catch {
            return false;
          }
          if (event === "log") {
            setLogs((prev) => [
              ...prev,
              { level: String(parsed.level ?? "info"), message: String(parsed.message ?? "") },
            ]);
          } else if (event === "stage") {
            setStageLabel(String(parsed.message ?? parsed.stage ?? ""));
          } else if (event === "done") {
            if (parsed.ok === false) failure = String(parsed.reason ?? "unknown");
            return true;
          }
          return false;
        };
        try {
          let terminal = false;
          while (!terminal) {
            const { value, done } = await reader.read();
            if (!mounted.current || controller.signal.aborted) return;
            buffer += decoder.decode(value, { stream: !done });
            let boundary: RegExpExecArray | null;
            while ((boundary = /\r?\n\r?\n/.exec(buffer))) {
              const raw = buffer.slice(0, boundary.index);
              buffer = buffer.slice(boundary.index + boundary[0].length);
              if (handleEvent(raw)) {
                terminal = true;
                break;
              }
            }
            if (done) {
              if (buffer.trim() && !terminal) handleEvent(buffer);
              break;
            }
          }
        } finally {
          void reader.cancel().catch(() => undefined);
          reader.releaseLock();
          if (streamReader.current === reader) streamReader.current = null;
        }
      }
      if (failure !== null) {
        setRollbackNotice(`回滚失败：${failure}。服务可能仍在新版本，请人工确认。`);
        toast.error(`回滚失败：${failure}`);
      } else if (mode === "restore") {
        setRollbackNotice(
          `已用备份恢复数据库并切回 ${previousVersion ?? "旧版本"}：备份之后新增的数据已丢失。`,
        );
        toast.success("已恢复备份并切回旧版本");
      } else {
        setRollbackNotice(`已切回 ${previousVersion ?? "旧版本"}，数据库保留，新数据未丢失。`);
        toast.success("已切回旧版本（数据库保留）");
      }
    } catch (err) {
      if (!mounted.current || controller.signal.aborted) return;
      const reason = friendlyNetworkMessage(err, "回滚失败");
      setRollbackNotice(reason);
      toast.error(reason);
    } finally {
      if (mounted.current) {
        setRollbackRunning(false);
        void check();
      }
    }
  };

  return (
    <section className="rounded-xl border border-line bg-surface p-4">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <h2><ArrowPathIcon size={14} /> 版本与更新</h2>
        <span className="text-xs tabular-nums text-faint font-mono">{runtimeVersion ?? "…"}</span>
      </div>
      <p className="text-[13px] text-muted" style={{ margin: 0 }}>
        当前版本 <b className="font-mono">{runtimeVersion ?? "未知"}</b>
        {authoritative ? <> · 最新 <b className="font-mono">{status?.latest.version}</b></> : null}
      </p>
      <p className="text-faint" style={{ margin: "6px 0 0", fontSize: 12 }}>
        <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium ${authoritative ? status?.updateAvailable ? "border-warn/25 bg-warn/10 text-warn" : "border-ok/25 bg-ok/10 text-ok" : "border-warn/25 bg-warn/10 text-warn"}`}>
          {authoritative ? status?.updateAvailable ? "发现新版本，可更新" : "已是最新版本" : "最新版本未知，镜像仓库不可用或元数据可能滞后，请稍后检查"}
        </span>
      </p>
      {inProgress ? (
        <p className="text-faint" style={{ margin: "6px 0 0", fontSize: 12 }}>
          <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium border-warn/25 bg-warn/10 text-warn">更新正在进行中，请勿重复操作</span>
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 10 }}>
        <button className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong" onClick={() => void check()} disabled={checking || updating}>
          <RefreshIcon size={14} />
          {checking ? "检查中…" : phase === "timeout" ? "手动确认更新" : "检查更新"}
        </button>
        <button
          className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-transparent bg-accent text-accent-fg hover:bg-accent/90"
          onClick={() => void update()}
          disabled={updating || phase === "timeout" || checking || !progressReady || !authoritative || !status?.updateAvailable || inProgress}
          title={updating || inProgress || phase === "timeout" ? "已有更新等待运行版本确认，请勿重复操作" : !authoritative ? "最新版本尚未确认" : status && !status.updateAvailable ? "已是最新版本，无需更新" : undefined}
        >
          {phase === "verifying" ? "确认运行版本中…" : phase === "applying" ? "更新中…" : "更新到最新"}
        </button>
      </div>
      <div style={{ marginTop: 10, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <button
          type="button"
          role="switch"
          aria-checked={includePrerelease}
          aria-label="获取预发布版本"
          className="group relative inline-flex h-5 w-9 items-center rounded-full border border-line-strong bg-surface-2 transition-colors data-[on=true]:border-accent/50 data-[on=true]:bg-accent/80 disabled:opacity-50"
          data-on={includePrerelease ? "true" : "false"}
          disabled={updating || inProgress}
          onClick={togglePrerelease}
        >
          <span className="inline-block size-3.5 translate-x-0.5 rounded-full bg-white transition-transform group-data-[on=true]:translate-x-4" />
        </button>
        <span style={{ fontSize: 13 }}>获取预发布版本</span>
        <span className="text-faint" style={{ fontSize: 12 }}>
          {includePrerelease ? "已开启，检查 beta、rc 等版本" : "已关闭，仅检查正式版"}
        </span>
      </div>
      {message ? (
        <p className="text-faint" role="status" style={{ margin: "8px 0 0", fontSize: 12 }}>{message}</p>
      ) : null}
      <ReleasePicker
        current={runtimeVersion}
        includePrerelease={includePrerelease}
        busy={updating || inProgress || phase === "timeout" || !progressReady}
        onSwitch={(version) => void update(version)}
      />
      {updating || logs.length > 0 ? (
        <div className="section" style={{ marginTop: 12 }}>
          {phase === "applying" ? <>
            <div className="update-progress">
              <div className="update-progress-fill" style={{ width: `${progressPct}%` }} />
            </div>
            <p className="text-faint" style={{ margin: "8px 0 0", fontSize: 12 }}>
              {stage >= 0 ? `第 ${currentStageIdx + 1}/${STAGES.length} 步：${stageLabel || (STAGE_LABELS[STAGES[currentStageIdx] ?? ""] ?? "")}` : "准备更新…"}
            </p>
          </> : null}
          {logs.length > 0 ? (
            <details className="update-logs" open={logsOpen} onToggle={(e) => setLogsOpen(e.currentTarget.open)}>
              <summary className="text-faint" style={{ fontSize: 12, cursor: "pointer" }}>
                {logsOpen ? "收起详细日志" : `查看详细日志（${logs.length} 行）`}
              </summary>
              <pre className="rounded-lg border border-line bg-surface-2" style={{ maxHeight: 220, marginTop: 8 }}>
                {logs.map((line) => `[${line.level}] ${line.message}`).join("\n")}
              </pre>
            </details>
          ) : null}
        </div>
      ) : null}
      {latestNeedsDecision ? (
        <div className="section" role="alert" data-testid="update-needs-decision">
          <h4>上次更新没有完成，服务可能停在半更新状态</h4>
          <p className="text-faint" style={{ margin: "6px 0 0", fontSize: 12 }}>
            {HISTORY_REASON_LABELS[latestNeedsDecision.reason ?? ""] ?? latestNeedsDecision.reason}。
            数据库没有被改动，更新期间写入的数据都还在。确认要回到更新前的状态时，可以恢复备份，这会丢失备份之后的新数据。
          </p>
          <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 8 }}>
            <button
              className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong"
              data-testid="needs-decision-restore"
              onClick={() => setPendingMode("restore")}
              disabled={!canRestore}
              title={canRestore ? "进入恢复备份的二次确认" : planReason(restorePlan)}
            >
              恢复备份并回到旧版本
            </button>
          </div>
        </div>
      ) : null}
      {progressReady ? (
        <div className="section">
          <h4>回滚 / 切换旧版本</h4>
          <p className="text-faint" style={{ margin: "6px 0 0", fontSize: 12 }}>
            回滚目标 <b className="font-mono">{previousVersion ?? "未知（暂无更新历史）"}</b>
            {rollbackPlan?.schemaVersion ? (
              <> · 当前 schema <span className="font-mono">{rollbackPlan.schemaVersion}</span></>
            ) : null}
            {rollbackPlan?.backupFile ? (
              <> · 可用备份 <span className="font-mono">{rollbackPlan.backupFile}</span></>
            ) : null}
          </p>
          {rollbackPlanError ? (
            <p className="text-faint" role="status" style={{ margin: "6px 0 0", fontSize: 12 }}>
              回滚检查失败：{rollbackPlanError}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 10 }}>
            <button
              className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong"
              data-testid="rollback-compatible"
              onClick={() => setPendingMode("compatible")}
              disabled={!canRollbackCompatible}
              title={
                canRollbackCompatible
                  ? "只把镜像切回旧版本，数据库与新数据保持不动"
                  : planReason(compatiblePlan)
              }
            >
              兼容回滚（保留新数据）
            </button>
            <button
              className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong"
              data-testid="rollback-restore"
              onClick={() => setPendingMode("restore")}
              disabled={!canRestore}
              title={
                canRestore
                  ? "先用备份覆盖数据库再切回旧版本，需要二次确认"
                  : planReason(restorePlan)
              }
              style={{ color: "var(--danger, #d9534f)" }}
            >
              恢复备份（会丢新数据）
            </button>
          </div>
          {compatiblePlan && !compatiblePlan.allowed ? (
            <p role="note" data-testid="rollback-compatible-reason" className="text-faint" style={{ margin: "8px 0 0", fontSize: 12, color: "var(--danger, #d9534f)" }}>
              兼容回滚已禁用：{planReason(compatiblePlan)}
              {compatiblePlan.blockingMigrations.length > 0
                ? `（缺少迁移：${compatiblePlan.blockingMigrations.join(", ")}）`
                : ""}
            </p>
          ) : null}
          {compatiblePlan?.allowed ? (
            <p className="text-faint" style={{ margin: "8px 0 0", fontSize: 12 }}>
              直接切回旧版本只切换镜像，数据库保留；更新后写入的新数据不会丢失。
            </p>
          ) : null}
          {restorePlan && !restorePlan.allowed ? (
            <p data-testid="rollback-restore-reason" className="text-faint" style={{ margin: "4px 0 0", fontSize: 12 }}>
              恢复备份已禁用：{planReason(restorePlan)}
            </p>
          ) : null}
          {pendingMode ? (
            <div className="section" role="alertdialog" aria-label="确认回滚" style={{ marginTop: 10 }}>
              <p style={{ margin: 0, fontSize: 13 }}>
                {pendingMode === "restore"
                  ? `恢复备份会用 ${rollbackPlan?.backupFile ?? "上次更新前的备份"} 覆盖当前数据库：备份之后新增或修改的数据会全部丢失。`
                  : `将把镜像切回 ${previousVersion ?? "旧版本"}，数据库保持不变（新数据不丢）。`}
              </p>
              <div className="flex flex-wrap items-center gap-2" style={{ marginTop: 8 }}>
                <button
                  className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-transparent bg-accent text-accent-fg hover:bg-accent/90"
                  data-testid="rollback-confirm"
                  onClick={() => void rollback(pendingMode)}
                >
                  {pendingMode === "restore" ? "确认恢复备份（会丢新数据）" : "确认兼容回滚"}
                </button>
                <button className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong" data-testid="rollback-cancel" onClick={() => setPendingMode(null)}>
                  取消
                </button>
              </div>
            </div>
          ) : null}
          {rollbackRunning ? (
            <p className="text-faint" role="status" style={{ margin: "8px 0 0", fontSize: 12 }}>
              回滚执行中… {stageLabel}
            </p>
          ) : null}
          {rollbackNotice ? (
            <p className="text-faint" role="status" style={{ margin: "8px 0 0", fontSize: 12 }}>
              {rollbackNotice}
            </p>
          ) : null}
        </div>
      ) : null}
      {history.length > 0 ? (
        <div className="section">
          <h4>更新历史</h4>
          <ul className="events">
            {history.slice(0, 10).map((entry) => {
              const active = isActive(entry);
              // 旧记录的 ok 只证明脚本退出成功，不宣称已观察到运行版本。
              const label = active ? entry.status === "running" ? "执行中" : "等待确认" : entry.status === "success" ? "成功" : entry.status === "failed" || !entry.ok ? "失败" : "脚本完成（未验证）";
              const rollbackLabel =
                entry.kind === "rollback"
                  ? entry.mode === "restore"
                    ? "回滚（恢复备份）"
                    : "回滚（保留数据）"
                  : null;
              return (
                <li key={entryKey(entry)}>
                  {rollbackLabel ? <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium border-warn/25 bg-warn/10 text-warn">{rollbackLabel}</span> : null}
                  <span className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium ${active || (!entry.status && entry.ok) ? "border-warn/25 bg-warn/10 text-warn" : entry.status === "success" ? "border-ok/25 bg-ok/10 text-ok" : "border-err/25 bg-err/10 text-err"}`}>{label}</span>
                  <span className="font-mono">{entry.from} → {entry.to}</span>
                  <span className="text-faint font-mono">{fmtTime(entry.at)}</span>
                  {entry.backupFile ? <span className="text-faint font-mono">{entry.backupFile}</span> : null}
                  {entry.reason ? <span className="text-faint">（{HISTORY_REASON_LABELS[entry.reason] ?? entry.reason}）</span> : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
