import { ListIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";
import { TaskDetailPage } from "./TaskDetailPage";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/tasks", label: "审查队列", group: "analysis", order: 22, icon: PageIcon, render: ({ route }) => route.startsWith("/tasks/") && route.length > 7 ? <TaskDetailPage id={route.slice(7)} /> : <TasksPage /> }];

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronRight,
  Columns3,
  Inbox,
  RefreshCw,
  Search,
} from "lucide-react";
import {
  bumpCache,
  cancelTasks,
  fetchTasks,
  rerunTasks,
  type TaskList,
  type TaskSummary,
} from "../lib/api";
import { navigate } from "../hooks/useHash";
import { timeAgo } from "../components/ui";
import { explainUnknown } from "../lib/errors";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { useToast } from "../components/Toast";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag, StatusPill, TypeChip } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Empty, ErrorPanel, LoadingRows } from "../ui/states";
import { Segmented, type SegmentedOption } from "../ui/segmented";
import { statusLabel } from "../ui/badge";
import {
  Menu,
  MenuCheckboxItem,
  MenuContent,
  MenuLabel,
  MenuTrigger,
} from "../ui/dropdown";
import { cn } from "../ui/cn";

const TYPE_FILTERS = ["all", "issue_analysis", "pr_review", "repository_index"] as const;
const STATUS_FILTERS = ["all", "queued", "running", "publishing", "completed", "failed", "retry_wait", "canceled"] as const;
/** 非终态任务：可手动取消（与后端 cancelTask 的活跃状态集合一致，含 leased）。 */
export const CANCELABLE_STATUS = new Set(["queued", "leased", "running", "publishing", "retry_wait"]);
export type SortKey = "subjectNumber" | "status" | "attempt" | "updatedAt" | "policy";

/** 任务表格列（列自定义用；key 持久化到 localStorage）。 */
const TASK_COLUMNS = [
  { key: "type", label: "类型" },
  { key: "subject", label: "对象" },
  { key: "status", label: "状态" },
  { key: "policy", label: "策略" },
  { key: "attempt", label: "尝试" },
  { key: "error", label: "上次错误" },
  { key: "updatedAt", label: "更新时间" },
] as const;
export type TaskColumnKey = (typeof TASK_COLUMNS)[number]["key"];
const COLUMNS_STORAGE_KEY = "apertureprism.tasks.columns";

function loadHiddenColumns(): Set<TaskColumnKey> {
  try {
    const raw = localStorage.getItem(COLUMNS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((k): k is TaskColumnKey => typeof k === "string"));
  } catch {
    return new Set();
  }
}
export type SortState = { key: SortKey; dir: "asc" | "desc" };

/** 按指定列对任务排序（纯函数，供组件与单元测试复用）。 */
export function sortTasks<T extends { subjectNumber?: number | null; status: string; attemptCount: number; policyVersion: string; updatedAt: string }>(
  items: T[],
  sort: SortState,
): T[] {
  const dir = sort.dir === "asc" ? 1 : -1;
  return [...items].sort((a, b) => {
    switch (sort.key) {
      case "subjectNumber": {
        const aN = a.subjectNumber ?? null;
        const bN = b.subjectNumber ?? null;
        if (aN === null && bN === null) return 0;
        if (aN === null) return 1; // 无编号的任务始终排最后
        if (bN === null) return -1;
        return (aN - bN) * dir;
      }
      case "status":
        return a.status.localeCompare(b.status) * dir;
      case "attempt":
        return (a.attemptCount - b.attemptCount) * dir;
      case "policy":
        return a.policyVersion.localeCompare(b.policyVersion) * dir;
      case "updatedAt":
      default:
        return a.updatedAt.localeCompare(b.updatedAt) * dir;
    }
  });
}

const TYPE_OPTIONS: SegmentedOption<string>[] = TYPE_FILTERS.map((t) => ({
  value: t,
  label: t === "all" ? "全部类型" : TypeChipLabel(t),
}));
const STATUS_OPTIONS: SegmentedOption<string>[] = STATUS_FILTERS.map((s) => ({
  value: s,
  label: s === "all" ? "全部状态" : statusLabel(s),
}));

export function TasksPage() {
  const [list, setList] = useState<TaskList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [type, setType] = useState<string>("all");
  const [status, setStatus] = useState<string>("all");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: "asc" | "desc" }>({
    key: "updatedAt",
    dir: "desc",
  });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rerunning, setRerunning] = useState(false);
  const [canceling, setCanceling] = useState<Set<string>>(new Set());
  const [hiddenColumns, setHiddenColumns] = useState<Set<TaskColumnKey>>(loadHiddenColumns);
  const toast = useToast();

  const toggleColumn = (key: TaskColumnKey) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      localStorage.setItem(COLUMNS_STORAGE_KEY, JSON.stringify([...next]));
      return next;
    });
  };

  const toggleSort = (key: SortKey) => {
    setSort((prev) =>
      prev.key === key
        ? { key, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { key, dir: key === "updatedAt" ? "desc" : "asc" },
    );
  };

  const refresh = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchTasks({ limit: 50 })
      .then(setList)
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load tasks");
        setList(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => refresh(), [refresh]);

  const loadMore = useCallback(() => {
    if (!list || list.nextOffset === undefined || loadingMore) return;
    setLoadingMore(true);
    fetchTasks({ limit: 50, offset: list.nextOffset })
      .then((more) => {
        const seen = new Set(list.items.map((t) => t.id));
        const fresh = more.items.filter((t) => !seen.has(t.id));
        setList({ items: [...list.items, ...fresh], nextOffset: more.nextOffset });
      })
      // 翻页失败要让用户知道，否则滚到底没反应会以为没有更多数据。
      .catch((err: unknown) =>
        toast.error(`加载更多任务失败：${explainUnknown(err)}`),
      )
      .finally(() => setLoadingMore(false));
  }, [list, loadingMore, toast]);

  const hasMore = list?.nextOffset !== undefined;
  const sentinelRef = useInfiniteScroll({
    hasMore,
    loading: loadingMore,
    onLoadMore: loadMore,
  });

  const items = useMemo(() => {
    if (!list) return [];
    const q = search.toLowerCase();
    return sortTasks(
      list.items.filter(
        (t) =>
          (type === "all" || t.taskType === type) &&
          (status === "all" || t.status === status) &&
          (!q || t.id.includes(q) || String(t.subjectNumber ?? "").includes(q) || t.policyVersion.toLowerCase().includes(q) || t.status.includes(q)),
      ),
      sort,
    );
  }, [list, type, status, search, sort]);

  const rerunnable = useMemo(
    () => new Set(items.filter((t) => t.status === "failed" || t.status === "canceled").map((t) => t.id)),
    [items],
  );

  const cancelable = useMemo(
    () => new Set(items.filter((t) => CANCELABLE_STATUS.has(t.status)).map((t) => t.id)),
    [items],
  );

  const selectedRerunnable = useMemo(
    () => new Set([...selected].filter((id) => rerunnable.has(id))),
    [selected, rerunnable],
  );
  const selectedCancelable = useMemo(
    () => new Set([...selected].filter((id) => cancelable.has(id))),
    [selected, cancelable],
  );

  const toggleSelected = (id: string) => {
    if (!rerunnable.has(id) && !cancelable.has(id)) return;
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllActionable = () => {
    const actionable = new Set([...rerunnable, ...cancelable]);
    if (actionable.size === 0) return;
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = [...actionable].every((id) => next.has(id));
      for (const id of actionable) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const clearSelected = () => setSelected(new Set());

  const doRerun = async () => {
    const ids = [...selectedRerunnable];
    if (ids.length === 0) return;
    if (!window.confirm(`确定要重新执行选中的 ${ids.length} 个任务吗？失败/已取消任务将回到队列重新运行。`)) return;
    setRerunning(true);
    try {
      const result = await rerunTasks(ids);
      toast.success(
        `已重新入队 ${result.rerun} 个任务${result.skipped > 0 ? `，跳过 ${result.skipped} 个（非失败/取消状态）` : ""}`,
      );
      setSelected(new Set());
      bumpCache();
      refresh();
    } catch (err) {
      toast.error(`重跑失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setRerunning(false);
    }
  };

  const doCancel = async (ids: string[]) => {
    if (ids.length === 0) return;
    if (!window.confirm(`确定要取消选中的 ${ids.length} 个任务吗？运行中的任务将被中断，排队/等待重试的任务将移出队列。`)) return;
    setCanceling(new Set(ids));
    try {
      const result = await cancelTasks(ids);
      toast.success(
        `已取消 ${result.canceled} 个任务${result.skipped > 0 ? `，跳过 ${result.skipped} 个（非活跃状态）` : ""}`,
      );
      setSelected(new Set());
      bumpCache();
      refresh();
    } catch (err) {
      toast.error(`取消失败：${explainUnknown(err)}`);
    } finally {
      setCanceling(new Set());
    }
  };

  const actionableCount = rerunnable.size + cancelable.size;
  const allActionableSelected =
    actionableCount > 0 && [...rerunnable, ...cancelable].every((id) => selected.has(id));

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="任务队列"
        description="Issue 分析与 PR 审查任务的执行状态"
        actions={
          <Button
            onClick={() => {
              bumpCache();
              refresh();
            }}
            disabled={loading}
          >
            <RefreshCw
              className={cn("size-3.5", loading && "animate-spin")}
              aria-hidden="true"
            />
            刷新
          </Button>
        }
      />

      <Card>
        <CardBody className="flex flex-col gap-2.5 p-3">
          <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
            <Segmented
              className="sm:w-auto"
              ariaLabel="按任务类型筛选"
              options={TYPE_OPTIONS}
              value={type}
              onChange={setType}
            />
            <div className="relative w-full min-w-0 sm:min-w-48 sm:flex-1">
              <Search
                className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint"
                aria-hidden="true"
              />
              <input
                className="h-8 w-full rounded-lg border border-line bg-surface-2 pr-3 pl-8 text-[13px] text-text outline-none transition-colors placeholder:text-faint focus:border-accent/60 focus:ring-2 focus:ring-accent/25"
                type="search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索任务 ID / 对象 / 策略…"
                aria-label="搜索任务"
              />
            </div>
          </div>
          <Segmented
            className="w-full"
            ariaLabel="按任务状态筛选"
            options={STATUS_OPTIONS}
            value={status}
            onChange={setStatus}
          />
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>任务</CardTitle>
            <span className="text-xs text-faint">{items.length} 条</span>
            {selected.size > 0 ? (
              <Badge tone="accent">已选 {selected.size} 项</Badge>
            ) : null}
          </div>
          <Menu>
            <MenuTrigger asChild>
              <Button variant="ghost" size="sm" aria-label="列设置">
                <Columns3 className="size-3.5" aria-hidden="true" />
                列设置
              </Button>
            </MenuTrigger>
            <MenuContent align="end" className="min-w-40">
              <MenuLabel>显示列</MenuLabel>
              {TASK_COLUMNS.map((col) => (
                <MenuCheckboxItem
                  key={col.key}
                  checked={!hiddenColumns.has(col.key)}
                  onCheckedChange={() => toggleColumn(col.key)}
                  onSelect={(e) => e.preventDefault()}
                >
                  {col.label}
                </MenuCheckboxItem>
              ))}
            </MenuContent>
          </Menu>
        </CardHeader>

        {actionableCount > 0 ? (
          <div className="flex flex-wrap items-center gap-3 border-b border-line px-4 py-2.5">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted select-none">
              <input
                type="checkbox"
                className="size-3.5 cursor-pointer accent-[var(--rd-accent)]"
                checked={allActionableSelected}
                onChange={toggleAllActionable}
              />
              全选可操作（{actionableCount}）
            </label>
            {selected.size > 0 ? (
              <div className="flex flex-wrap items-center gap-2">
                {selectedRerunnable.size > 0 ? (
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void doRerun()}
                    disabled={rerunning || canceling.size > 0}
                  >
                    {rerunning ? "重跑中…" : `重新执行（${selectedRerunnable.size}）`}
                  </Button>
                ) : null}
                {selectedCancelable.size > 0 ? (
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => void doCancel([...selectedCancelable])}
                    disabled={canceling.size > 0 || rerunning}
                  >
                    {canceling.size > 0 ? "取消中…" : `取消（${selectedCancelable.size}）`}
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={clearSelected}
                  disabled={rerunning || canceling.size > 0}
                >
                  取消选择
                </Button>
              </div>
            ) : null}
          </div>
        ) : null}

        {error ? (
          <CardBody>
            <ErrorPanel error={error} onRetry={refresh} />
          </CardBody>
        ) : loading ? (
          <CardBody>
            <LoadingRows rows={6} />
          </CardBody>
        ) : items.length === 0 ? (
          <Empty
            icon={<Inbox className="size-5" aria-hidden="true" />}
            title="暂无任务"
            hint="通过 GitHub Webhook 或任务 API 创建任务后，将在这里显示"
          />
        ) : (
          <div className="rd-scroll overflow-x-auto">
            <table className="w-full border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11px] font-medium tracking-wider text-faint uppercase">
                  <th className="w-10 px-3 py-2.5" />
                  {!hiddenColumns.has("type") ? <th className="px-3 py-2.5 font-medium">类型</th> : null}
                  {!hiddenColumns.has("subject") ? (
                    <SortableTh label="对象" active={sort.key === "subjectNumber"} dir={sort.dir} onClick={() => toggleSort("subjectNumber")} />
                  ) : null}
                  {!hiddenColumns.has("status") ? (
                    <SortableTh label="状态" active={sort.key === "status"} dir={sort.dir} onClick={() => toggleSort("status")} />
                  ) : null}
                  {!hiddenColumns.has("policy") ? (
                    <SortableTh label="策略" active={sort.key === "policy"} dir={sort.dir} onClick={() => toggleSort("policy")} />
                  ) : null}
                  {!hiddenColumns.has("attempt") ? (
                    <SortableTh label="尝试" active={sort.key === "attempt"} dir={sort.dir} onClick={() => toggleSort("attempt")} />
                  ) : null}
                  {!hiddenColumns.has("error") ? <th className="px-3 py-2.5 font-medium">上次错误</th> : null}
                  {!hiddenColumns.has("updatedAt") ? (
                    <SortableTh label="更新时间" active={sort.key === "updatedAt"} dir={sort.dir} onClick={() => toggleSort("updatedAt")} />
                  ) : null}
                  <th className="px-3 py-2.5" />
                </tr>
              </thead>
              <tbody>
                {items.map((task) => (
                  <TaskRow
                    key={task.id}
                    task={task}
                    rerunnable={rerunnable.has(task.id)}
                    cancelable={cancelable.has(task.id)}
                    canceling={canceling.has(task.id)}
                    selected={selected.has(task.id)}
                    onToggle={() => toggleSelected(task.id)}
                    onCancel={() => void doCancel([task.id])}
                    hiddenColumns={hiddenColumns}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}

        {hasMore || loadingMore ? (
          <div ref={sentinelRef} className="border-t border-line py-3 text-center text-xs text-faint">
            {loadingMore ? "加载中…" : "向下滚动加载更多"}
          </div>
        ) : null}
      </Card>
    </div>
  );
}

function TaskRow({
  task,
  rerunnable,
  cancelable,
  canceling,
  selected,
  onToggle,
  onCancel,
  hiddenColumns,
}: {
  task: TaskSummary;
  rerunnable: boolean;
  cancelable: boolean;
  canceling: boolean;
  selected: boolean;
  onToggle: () => void;
  onCancel: () => void;
  hiddenColumns: Set<TaskColumnKey>;
}) {
  return (
    <tr
      className={cn(
        "group cursor-pointer border-b border-line/70 transition-colors last:border-0 hover:bg-surface-2/55",
        selected && "bg-accent/[0.06] hover:bg-accent/[0.09]",
      )}
      onClick={() => navigate(`/tasks/${task.id}`)}
    >
      <td className="w-10 px-3 py-2.5 align-middle" onClick={(e) => e.stopPropagation()}>
        <input
          type="checkbox"
          className="size-3.5 cursor-pointer accent-[var(--rd-accent)] disabled:cursor-not-allowed disabled:opacity-35"
          checked={selected}
          disabled={!rerunnable && !cancelable}
          onChange={onToggle}
          aria-label={`选择任务 ${task.id.slice(0, 8)}`}
          title={
            rerunnable
              ? "选择以重新执行"
              : cancelable
                ? "选择以取消"
                : "仅失败/取消任务可重新执行，运行中/排队任务可取消"
          }
        />
      </td>
      {!hiddenColumns.has("type") ? (
        <td className="px-3 py-2.5">
          <TypeChip type={task.taskType} />
        </td>
      ) : null}
      {!hiddenColumns.has("subject") ? (
        <td className="px-3 py-2.5 font-mono text-[13px] tabular-nums text-text">
          <span>#{task.subjectNumber ?? "—"}</span>
        </td>
      ) : null}
      {!hiddenColumns.has("status") ? (
        <td className="px-3 py-2.5">
          <StatusPill status={task.status} />
        </td>
      ) : null}
      {!hiddenColumns.has("policy") ? (
        <td className="px-3 py-2.5">
          <MonoTag>{task.policyVersion}</MonoTag>
        </td>
      ) : null}
      {!hiddenColumns.has("attempt") ? (
        <td className="px-3 py-2.5 font-mono text-xs text-muted tabular-nums">
          {task.attemptCount}/{task.maxAttempts}
        </td>
      ) : null}
      {!hiddenColumns.has("error") ? (
        <td className="px-3 py-2.5">
          {task.lastErrorCategory ? (
            <Badge tone="err" className="rounded-md font-mono">
              {task.lastErrorCategory}
            </Badge>
          ) : (
            <span className="text-faint">—</span>
          )}
        </td>
      ) : null}
      {!hiddenColumns.has("updatedAt") ? (
        <td className="px-3 py-2.5 text-xs whitespace-nowrap text-muted">
          {timeAgo(task.updatedAt)}
        </td>
      ) : null}
      <td className="px-3 py-2.5 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-2">
          {cancelable ? (
            <Button
              variant="danger"
              size="sm"
              disabled={canceling}
              onClick={(e) => {
                e.stopPropagation();
                onCancel();
              }}
            >
              {canceling ? "取消中…" : "取消"}
            </Button>
          ) : null}
          <ChevronRight
            className="size-4 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-muted"
            aria-hidden="true"
          />
        </div>
      </td>
    </tr>
  );
}

function TypeChipLabel(type: string): string {
  return { issue_analysis: "Issue", pr_review: "PR", repository_index: "索引" }[type] ?? type;
}

function SortableTh(props: {
  label: string;
  active: boolean;
  dir: "asc" | "desc";
  onClick: () => void;
}) {
  return (
    <th
      className="px-3 py-2.5 font-medium"
      aria-sort={props.active ? (props.dir === "asc" ? "ascending" : "descending") : "none"}
    >
      <button
        type="button"
        className={cn(
          "inline-flex cursor-pointer items-center gap-1 rounded text-[11px] font-medium tracking-wider uppercase transition-colors",
          props.active ? "text-text" : "text-faint hover:text-muted",
        )}
        onClick={props.onClick}
      >
        {props.label}
        <span
          className={cn("text-[10px]", props.active ? "text-accent" : "text-faint/70")}
          aria-hidden="true"
        >
          {props.active ? (props.dir === "asc" ? "↑" : "↓") : "↕"}
        </span>
      </button>
    </th>
  );
}