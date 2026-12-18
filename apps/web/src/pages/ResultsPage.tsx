import { BugIcon as IssuePageIcon, PullRequestIcon as PrPageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** Issue 与 PR 共用结果查看器，路由参数在声明处固定，避免散落两个入口。 */
export const consolePages: ConsolePage[] = [
  { path: "/issues", label: "Issue 分析", group: "analysis", order: 20, icon: IssuePageIcon, render: () => <ResultsPage type="issue" label="Issue 分析" /> },
  { path: "/pr", label: "PR 审查", group: "analysis", order: 21, icon: PrPageIcon, render: () => <ResultsPage type="pr" label="PR 审查" /> },
];

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  bumpCache,
  deleteResults,
  fetchResults,
  revokeSubject,
  type ResultList,
  type SubjectResult,
} from "../lib/api";
import { Empty, ErrorPanel, JsonBlock, LoadingRows, fmtTime, shortText } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { cn } from "../ui/cn";
import { ChevronDown, ChevronRight, Download, RefreshCw, Search, XCircle } from "lucide-react";
import { explainUnknown } from "../lib/errors";
import {
  issueCategoryLabel,
  suggestedLabelLabel,
} from "../lib/labels";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { useToast } from "../components/Toast";
import { isLocalRuntime } from "../lib/api-base";
import { authHeaders, notifyUnauthorized } from "../lib/auth";
import { attachmentFileName, saveBlob } from "../lib/api/download";

type NormResult = {
  root: Record<string, unknown>;
  isIssue: boolean;
  summary: string;
  related: { issueNumber: number; repositoryFullName: string | null; score: number; reasons: string[] }[];
};

function normalizeResult(result: unknown): NormResult {
  const raw = (typeof result === "object" && result !== null ? result : {}) as Record<string, unknown>;
  const root = (raw.result && typeof raw.result === "object"
    ? (raw.result as Record<string, unknown>)
    : raw) as Record<string, unknown>;
  const isIssue =
    typeof root.severity === "string" || typeof root.priority === "string";
  const summary =
    (typeof root.summary === "string" && root.summary) ||
    (typeof root.verdict === "string" && root.verdict) ||
    "";
  const related = Array.isArray(raw.related)
    ? (raw.related as Record<string, unknown>[])
        .map((r) => ({
          issueNumber:
            typeof r.issueNumber === "number" ? r.issueNumber : Number(r.issue_number ?? 0),
          repositoryFullName:
            typeof r.repositoryFullName === "string" ? r.repositoryFullName : null,
          score: typeof r.score === "number" ? r.score : 0,
          reasons: Array.isArray(r.reasons)
            ? r.reasons.filter((x): x is string => typeof x === "string")
            : [],
        }))
        .filter((r) => r.issueNumber > 0)
    : [];
  return { root, isIssue, summary, related };
}

type Conf = { severity?: number; rootCause?: number; suggestion?: number };

function resultKey(item: SubjectResult): string {
  return `${item.subjectType}:${item.subjectNumber}:${item.revision}`;
}

export function ResultsPage(props: { type: "issue" | "pr"; label: string }) {
  const [list, setList] = useState<ResultList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkRevoking, setBulkRevoking] = useState(false);
  const toast = useToast();

  const refresh = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchResults(props.type)
      .then(setList)
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load results");
        setList(null);
      })
      .finally(() => setLoading(false));
  }, [props.type]);

  useEffect(() => refresh(), [refresh]);

  const loadMore = useCallback(() => {
    if (!list || list.nextOffset === undefined || loadingMore) return;
    setLoadingMore(true);
    fetchResults(props.type, list.nextOffset)
      .then((more) => {
        const seen = new Set(list.items.map((r) => `${r.subjectType}:${r.subjectNumber}:${r.revision}`));
        const fresh = more.items.filter((r) => !seen.has(`${r.subjectType}:${r.subjectNumber}:${r.revision}`));
        // Append, never replace: an empty page must not wipe the loaded list.
        setList({ items: [...list.items, ...fresh], nextOffset: more.nextOffset });
      })
      // 翻页失败要让用户知道，否则滚到底没反应会以为没有更多数据。
      .catch((err: unknown) =>
        toast.error(`加载更多结果失败：${explainUnknown(err)}`),
      )
      .finally(() => setLoadingMore(false));
  }, [list, loadingMore, props.type, toast]);

  const filtered = useMemo(() => {
    if (!list) return [];
    const q = search.trim().toLowerCase();
    if (!q) return list.items;
    return list.items.filter((item) => {
      const n = normalizeResult(item.result);
      return (
        String(item.subjectNumber).includes(q) ||
        item.repositoryFullName.toLowerCase().includes(q) ||
        n.summary.toLowerCase().includes(q)
      );
    });
  }, [list, search]);

  const hasMore = list?.nextOffset !== undefined;
  const sentinelRef = useInfiniteScroll({
    hasMore,
    loading: loadingMore,
    onLoadMore: loadMore,
  });

  const toggleSelected = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const toggleAllVisible = () => {
    if (filtered.length === 0) return;
    const keys = filtered.map(resultKey);
    setSelected((prev) => {
      const next = new Set(prev);
      const allSelected = keys.every((k) => next.has(k));
      for (const k of keys) {
        if (allSelected) next.delete(k);
        else next.add(k);
      }
      return next;
    });
  };

  const clearSelected = () => setSelected(new Set());

  const bulkRevoke = async () => {
    const targets = filtered.filter((item) => selected.has(resultKey(item)));
    if (targets.length === 0) return;
    if (
      !window.confirm(
        `确定要批量撤回选中的 ${targets.length} 个结果吗？将删除对应评论、撤销 Review 并移除建议标签，且不可恢复。`,
      )
    )
      return;
    setBulkRevoking(true);
    let ok = 0;
    const failures: string[] = [];
    for (const item of targets) {
      try {
        await revokeSubject({
          repositoryFullName: item.repositoryFullName,
          number: item.subjectNumber,
          type: item.subjectType,
        });
        ok += 1;
      } catch (err) {
        // 保留失败原因：原先整个 catch 丢弃异常，用户只看到一个计数。
        failures.push(`#${item.subjectNumber} ${explainUnknown(err)}`);
      }
    }
    if (failures.length === 0) {
      toast.success(`批量撤回完成：成功 ${ok} 个`);
    } else {
      // 全部失败时用成功样式会让用户以为已经撤回。
      const detail = failures.slice(0, 3).join("；");
      const more = failures.length > 3 ? ` 等 ${failures.length} 项` : "";
      toast.error(
        `批量撤回：成功 ${ok} 个，失败 ${failures.length} 个 — ${detail}${more}`,
      );
    }
    setSelected(new Set());
    bumpCache();
    refresh();
    setBulkRevoking(false);
  };

  const exportResults = () => {
    if (filtered.length === 0) return;
    const blob = new Blob([JSON.stringify(filtered, null, 2)], {
      type: "application/json",
    });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-");
    anchor.href = url;
    anchor.download = `apertureprism-${props.type}-${stamp}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    toast.success(`已导出 ${filtered.length} 条${props.type === "pr" ? " PR 审查" : " Issue 分析"}结果`);
  };

  const bulkDelete = async () => {
    const targets = filtered.filter((item) => selected.has(resultKey(item)));
    if (targets.length === 0) return;
    if (
      !window.confirm(
        `确定要删除选中的 ${targets.length} 个结果记录吗？将同时移除对应任务的评论/Review/Check Run 发布书签；GitHub 上已发布的评论/Review 不会自动删除，可先用「撤回」。此操作不可恢复。`,
      )
    )
      return;
    setBulkRevoking(true);
    try {
      const result = await deleteResults(
        targets.map((item) => ({
          subjectType: item.subjectType,
          subjectNumber: item.subjectNumber,
          repositoryFullName: item.repositoryFullName,
          revision: item.revision,
        })),
      );
      toast.success(
        `已删除 ${result.deleted} 条结果记录${result.notFound > 0 ? `，未匹配 ${result.notFound} 条` : ""}`,
      );
      setSelected(new Set());
      bumpCache();
      refresh();
    } catch (err) {
      toast.error(`删除失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBulkRevoking(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={props.label}
        description="已持久化的结构化分析结果"
        actions={
          <>
            <Button
              onClick={exportResults}
              disabled={loading || filtered.length === 0}
            >
              <Download className="size-3.5" aria-hidden="true" />
              导出
            </Button>
            <Button onClick={() => { bumpCache(); refresh(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      <Card>
        <CardHeader className="justify-between gap-3">
          <CardTitle>结果</CardTitle>
          <div className="flex items-center gap-2">
            <Badge tone="neutral" className="font-mono">{list?.items.length ?? "–"} 条</Badge>
            {selected.size > 0 ? (
              <Badge tone="accent">已选 {selected.size} 项</Badge>
            ) : null}
          </div>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center gap-2.5">
            <label className="relative flex min-w-[220px] flex-1 items-center">
              <Search className="pointer-events-none absolute left-2.5 size-3.5 text-faint" aria-hidden="true" />
              <Input
                type="search"
                className="w-full pl-8"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索 #编号 / 仓库/摘要…"
                aria-label="搜索结果"
              />
            </label>
            {filtered.length > 0 ? (
              <label className="flex items-center gap-1.5 text-xs text-muted">
                <input
                  type="checkbox"
                  className="accent-accent"
                  checked={filtered.every((i) => selected.has(resultKey(i))) && selected.size > 0}
                  onChange={toggleAllVisible}
                />
                全选本页（{filtered.length}）
              </label>
            ) : null}
            {selected.size > 0 ? (
              <>
                <Button variant="primary" size="sm" onClick={() => void bulkRevoke()} disabled={bulkRevoking}>
                  {bulkRevoking ? "撤回中…" : `批量撤回（${selected.size}）`}
                </Button>
                <Button size="sm" onClick={() => void bulkDelete()} disabled={bulkRevoking}>
                  批量删除
                </Button>
                <Button size="sm" variant="ghost" onClick={clearSelected} disabled={bulkRevoking}>
                  取消选择
                </Button>
              </>
            ) : null}
          </div>

          {error ? (
            <ErrorPanel error={error} onRetry={refresh} />
          ) : loading ? (
            <LoadingRows />
          ) : !list ? (
            <Empty title="暂无数据" />
          ) : filtered.length === 0 ? (
            <Empty title={search ? "无匹配结果" : "暂无结果"} hint={search ? "换个关键词试试" : "Worker 完成一次分析并发布后，结构化结果将显示在这里"} />
          ) : (
            <div className="flex flex-col gap-3">
              {filtered.map((item) => (
                <ResultCard
                  key={item.createdAt + item.subjectNumber}
                  item={item}
                  selected={selected.has(resultKey(item))}
                  onToggleSelect={() => toggleSelected(resultKey(item))}
                />
              ))}
            </div>
          )}

          {hasMore || loadingMore ? (
            <div ref={sentinelRef} className="py-2 text-center text-xs text-faint">
              {loadingMore ? "加载中…" : "向下滚动加载更多"}
            </div>
          ) : null}
        </CardBody>
      </Card>
    </div>
  );
}

function ResultCard({
  item,
  selected,
  onToggleSelect,
}: {
  item: SubjectResult;
  selected: boolean;
  onToggleSelect: () => void;
}) {
  const norm = normalizeResult(item.result);
  const [open, setOpen] = useState(false);
  const [revoking, setRevoking] = useState(false);
  const [exporting, setExporting] = useState(false);
  const toast = useToast();
  const localMode = isLocalRuntime();

  // 本地模式才有按主体导出：/results/pr/<number>/sarif（文件名 owner-repo-pr-number）。
  const exportSarif = async () => {
    setExporting(true);
    try {
      // 不同仓库可能有相同编号的 PR，必须带上仓库与版本，只导出当前这张卡片。
      const scope = new URLSearchParams({
        repository: item.repositoryFullName,
        revision: item.revision,
      });
      const response = await fetch(
        `/results/${item.subjectType}/${item.subjectNumber}/sarif?${scope.toString()}`,
        { headers: { accept: "application/sarif+json", ...authHeaders() } },
      );
      if (response.status === 401) {
        notifyUnauthorized();
        throw new Error("unauthorized");
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as {
          reason?: string;
          detail?: string;
        };
        throw new Error(body.detail ?? body.reason ?? `导出失败（${response.status}）`);
      }
      const fallback = `${item.repositoryFullName.replace("/", "-")}-pr-${item.subjectNumber}.sarif.json`;
      saveBlob(
        await response.blob(),
        attachmentFileName(response.headers.get("content-disposition"), fallback),
      );
      toast.success(`已导出 SARIF：${fallback}`);
    } catch (err) {
      toast.error(`导出 SARIF 失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setExporting(false);
    }
  };

  const revoke = async () => {
    const what = item.subjectType === "pr" ? "该 PR 的 AI 审查" : "该 Issue 的分析结果";
    if (!window.confirm(`确定要撤回${what}吗？将删除评论、撤销 Review 并移除建议标签，且不可恢复。`)) return;
    setRevoking(true);
    try {
      const result = await revokeSubject({
        repositoryFullName: item.repositoryFullName,
        number: item.subjectNumber,
        type: item.subjectType,
      });
      const parts: string[] = [];
      if (result.revoked.comments > 0) parts.push(`评论 ${result.revoked.comments} 条`);
      if (result.revoked.reviews > 0) parts.push(`Review ${result.revoked.reviews} 个`);
      if (result.revoked.labels > 0) parts.push(`标签 ${result.revoked.labels} 个`);
      toast.success(parts.length > 0 ? `已撤回：${parts.join("、")}` : "未找到需要撤回的内容（可能已被清理）");
      bumpCache();
    } catch (err) {
      toast.error(`撤回失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setRevoking(false);
    }
  };

  return (
    <article
      className={cn(
        "rounded-xl border bg-surface transition-colors",
        selected ? "border-accent/50 ring-1 ring-accent/30" : "border-line",
      )}
    >
      <div className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-2.5">
        <label className="flex items-center" title="选择以批量撤回">
          <input
            type="checkbox"
            className="accent-accent"
            checked={selected}
            onChange={onToggleSelect}
            aria-label={`选择 #${item.subjectNumber}`}
          />
        </label>
        <span className="text-sm font-semibold text-text">
          #{item.subjectNumber}{" "}
          <span className="font-mono text-xs font-normal text-muted">{item.repositoryFullName}</span>
        </span>
        <Badge tone="neutral" className="font-mono">{shortText(item.revision, 10)}</Badge>
        <span className="text-xs text-faint">{fmtTime(item.createdAt)}</span>
        <Badge tone="ok" dot>已发布</Badge>
        <a
          className="ml-auto inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-text"
          href={githubUrl(item)}
          target="_blank"
          rel="noreferrer"
        >
          GitHub ↗
        </a>
        {localMode && item.subjectType === "pr" ? (
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-muted transition-colors hover:bg-surface-2 hover:text-text disabled:opacity-50"
            onClick={() => void exportSarif()}
            disabled={exporting}
            aria-label="导出该 PR 的 SARIF"
          >
            <Download className="size-3.5" aria-hidden="true" />
            {exporting ? "导出中…" : "SARIF"}
          </button>
        ) : null}
        <button
          type="button"
          className="inline-flex h-7 items-center gap-1.5 rounded-md px-2 text-xs font-medium text-err transition-colors hover:bg-err/10 disabled:opacity-50"
          onClick={revoke}
          disabled={revoking}
          aria-label="一键撤回已发布的 AI 审查"
        >
          <XCircle className="size-3.5" aria-hidden="true" />
          {revoking ? "撤回中…" : "撤回"}
        </button>
      </div>

      <div className="flex flex-col gap-3 px-4 py-3.5">
        {norm.isIssue ? <IssueBody norm={norm} /> : <PrBody norm={norm} />}

        <button
          type="button"
          className="inline-flex w-fit items-center gap-1.5 rounded-md border border-line bg-surface-2 px-2.5 py-1 text-xs font-medium text-muted transition-colors hover:text-text"
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <ChevronRight className="size-3.5" aria-hidden="true" />}
          {open ? "收起原始数据" : "查看原始数据"}
        </button>
        {open ? <JsonBlock data={item.result} /> : null}
      </div>
    </article>
  );
}

function SectionBlock({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 border-t border-line pt-3">
      <h4 className="text-xs font-semibold tracking-wide text-text">{title}</h4>
      {children}
    </div>
  );
}

function IssueBody({ norm }: { norm: NormResult }) {
  const r = norm.root;
  const conf = Object.keys(r).includes("confidence")
    ? (r.confidence as Conf)
    : undefined;
  const labels = stringArr(r.suggestedLabels);
  const missing = stringArr(r.missingInformation);
  const actions = stringArr(r.suggestedActions);
  const evidence = arrOf(r.evidence);
  const suggestedTitle = str(r.suggestedTitle);
  const probableCause = str(r.probableCause);
  const suggestedAssignee = str(r.suggestedAssignee)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  const troubleshooting = stringArr(r.troubleshooting);
  const proposedChanges = arrOf(r.proposedChanges).map((p) => ({
    path: str(p.path),
    locator: str(p.locator),
    change: str(p.change),
  }));

  return (
    <>
      <p className="text-[13px] leading-relaxed text-text">{norm.summary || "无摘要"}</p>

      <div className="flex flex-wrap items-center gap-1.5">
        <SeverityBadge value={str(r.severity)} />
        <PriorityBadge value={str(r.priority)} />
        <QualityBadge value={str(r.quality)} />
        {typeof r.category === "string" ? <CategoryPill value={r.category} /> : null}
      </div>

      {suggestedTitle ? (
        <SectionBlock title="建议标题">
          <p className="text-[13px] leading-relaxed text-muted">{suggestedTitle}</p>
        </SectionBlock>
      ) : null}

      {probableCause ? (
        <SectionBlock title="根因分析">
          <p className="text-[13px] leading-relaxed text-muted">{probableCause}</p>
        </SectionBlock>
      ) : null}

      {conf ? (
        <SectionBlock title="置信度">
          <div className="flex flex-col gap-2">
            <ConfItem label="Severity" value={conf.severity} />
            <ConfItem label="Root Cause" value={conf.rootCause} />
            <ConfItem label="Suggestion" value={conf.suggestion} />
          </div>
        </SectionBlock>
      ) : null}

      {evidence.length > 0 ? (
        <SectionBlock title="依据（Evidence）">
          <ul className="flex flex-col gap-1.5">
            {evidence.map((e, i) => (
              <li key={i} className="rounded-md bg-surface-2 px-2.5 py-1.5 font-mono text-xs break-words text-muted">
                {str(e?.kind ?? "")} — {str(e?.excerpt ?? "")}
              </li>
            ))}
          </ul>
        </SectionBlock>
      ) : null}

      {troubleshooting.length > 0 ? (
        <SectionBlock title="排查步骤">
          <ol className="list-decimal space-y-1 pl-5 text-[13px] leading-relaxed text-muted">
            {troubleshooting.map((t, i) => (
              <li key={i}>{t}</li>
            ))}
          </ol>
        </SectionBlock>
      ) : null}

      {missing.length > 0 ? (
        <SectionBlock title="缺失信息">
          <ul className="list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-muted">
            {missing.map((m, i) => (
              <li key={i}>{m}</li>
            ))}
          </ul>
        </SectionBlock>
      ) : null}

      {suggestedAssignee.length > 0 ? (
        <SectionBlock title="建议指派人">
          <p className="text-[13px] text-muted">
            {suggestedAssignee.map((login) => `@${login}`).join(" ")}
          </p>
        </SectionBlock>
      ) : null}

      {labels.length > 0 ? (
        <SectionBlock title="建议标签">
          <div className="flex flex-wrap gap-1.5">
            {labels.map((l, i) => (
              <Badge key={i} tone="neutral">{suggestedLabelLabel(l)}</Badge>
            ))}
          </div>
        </SectionBlock>
      ) : null}

      {proposedChanges.length > 0 ? (
        <SectionBlock title="建议改动">
          <ul className="flex flex-col gap-1.5">
            {proposedChanges.map((p, i) => (
              <li key={i} className="text-[13px] leading-relaxed text-muted">
                <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-xs text-text">
                  {p.path}
                  {p.locator ? `:${p.locator}` : ""}
                </code>
                <span> — {p.change}</span>
              </li>
            ))}
          </ul>
          {proposedChanges.every((p) => !p.locator) ? (
            <p className="text-xs text-faint">
              提示：开启「分析设置 → Issue 深度分析（读取源码）」后，建议改动会精确到文件行号。
            </p>
          ) : null}
        </SectionBlock>
      ) : null}

      {actions.length > 0 ? (
        <SectionBlock title="建议动作">
          <ul className="list-disc space-y-1 pl-5 text-[13px] leading-relaxed text-muted">
            {actions.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </SectionBlock>
      ) : null}

      {norm.related.length > 0 ? (
        <SectionBlock title="语义关联 Issue">
          <ul className="flex flex-col gap-1.5 text-[13px]">
            {norm.related.slice(0, 5).map((rel, i) => (
              <li key={i}>
                <a
                  className="font-medium text-accent hover:underline"
                  href={`https://github.com/${rel.repositoryFullName ?? "unknown/repo"}/issues/${rel.issueNumber}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  #{rel.issueNumber}
                </a>
                <span className="text-xs text-faint">
                  {" "}· {rel.repositoryFullName ?? "unknown/repo"}（{Math.round(rel.score * 100)}%
                  {rel.reasons.includes("signal") ? " 信号" : " 文本"}相似）
                </span>
              </li>
            ))}
          </ul>
        </SectionBlock>
      ) : null}
    </>
  );
}

export type PrFinding = {
  rule: string;
  severity: string;
  file: string;
  message: string;
  evidence: string;
  suggestion: string;
  afterLine: number;
};

export type PrParsed = {
  summary: string;
  overallTone: string | null;
  stats: { files: number; additions: number; deletions: number } | null;
  findings: PrFinding[];
};

/** 规范化 PR 审查结果（pr-review/v1 契约），供展示与单元测试复用。 */
export function parsePrResult(root: Record<string, unknown>): PrParsed | null {
  if (typeof root.summary !== "string" && !Array.isArray(root.findings)) return null;
  const findings = Array.isArray(root.findings)
    ? (root.findings as Record<string, unknown>[]).map((f) => ({
        rule: typeof f.rule === "string" ? f.rule : "rule",
        severity: typeof f.severity === "string" ? f.severity : "info",
        file: typeof f.file === "string" ? f.file : "",
        message: typeof f.message === "string" ? f.message : "",
        evidence: typeof f.evidence === "string" ? f.evidence : "",
        suggestion: typeof f.suggestion === "string" ? f.suggestion : "",
        afterLine: typeof f.afterLine === "number" ? f.afterLine : 0,
      }))
    : [];
  const hasStats =
    typeof root.changedFileCount === "number" ||
    typeof root.additions === "number" ||
    typeof root.deletions === "number";
  return {
    summary: typeof root.summary === "string" ? root.summary : "",
    overallTone: typeof root.overallTone === "string" ? root.overallTone : null,
    stats: hasStats
      ? {
          files: typeof root.changedFileCount === "number" ? root.changedFileCount : 0,
          additions: typeof root.additions === "number" ? root.additions : 0,
          deletions: typeof root.deletions === "number" ? root.deletions : 0,
        }
      : null,
    findings,
  };
}

function PrBody({ norm }: { norm: NormResult }) {
  const pr = parsePrResult(norm.root);
  if (!pr) return <p className="text-[13px] leading-relaxed text-text">{norm.summary || "查看原始数据以展开分析内容"}</p>;

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        {pr.overallTone ? <ToneBadge tone={pr.overallTone} /> : null}
        {pr.stats ? (
          <Badge tone="neutral" className="font-mono">
            {pr.stats.files} 文件 · +{pr.stats.additions}/-{pr.stats.deletions}
          </Badge>
        ) : null}
        <Badge tone="neutral">{pr.findings.length} 条发现</Badge>
      </div>

      {pr.summary ? <p className="text-[13px] leading-relaxed text-text">{pr.summary}</p> : null}

      {pr.findings.length > 0 ? (
        <SectionBlock title="审查发现（Findings）">
          <ul className="flex flex-col gap-2">
            {pr.findings.map((f, i) => (
              <li key={i} className="rounded-lg border border-line bg-surface-2/40 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={findingTone(f.severity)}>{f.severity}</Badge>
                  <span className="font-mono text-xs font-medium text-text">{f.rule}</span>
                  <span className="font-mono text-xs text-faint">
                    {f.file}
                    {f.afterLine ? `:${f.afterLine}` : ""}
                  </span>
                </div>
                {f.message ? <p className="mt-1.5 text-[13px] leading-relaxed text-text">{f.message}</p> : null}
                {f.evidence ? (
                  <pre className="mt-1.5 overflow-x-auto rounded-md border border-line bg-surface p-2.5 font-mono text-xs leading-relaxed text-muted">
                    {f.evidence}
                  </pre>
                ) : null}
                {f.suggestion ? (
                  <p className="mt-1.5 text-[13px] leading-relaxed text-muted">建议：{f.suggestion}</p>
                ) : null}
              </li>
            ))}
          </ul>
        </SectionBlock>
      ) : null}
    </>
  );
}

const TONE_LABELS: Record<string, string> = {
  approve: "通过",
  changes_requested: "需修改",
  comment: "评论",
};

function ToneBadge({ tone }: { tone: string }) {
  const t = tone === "approve" ? "ok" : tone === "changes_requested" ? "err" : "neutral";
  return <Badge tone={t} dot>{TONE_LABELS[tone] ?? tone}</Badge>;
}

function findingTone(value: string): "err" | "warn" | "info" | "neutral" {
  switch (value.toLowerCase()) {
    case "critical":
    case "high":
      return "err";
    case "medium":
      return "warn";
    case "low":
      return "info";
    default:
      return "neutral";
  }
}

function ConfItem({ label, value }: { label: string; value?: number }) {
  const pct = value === undefined ? 0 : Math.round(value * 100);
  return (
    <div className="flex items-center gap-2.5 text-xs">
      <span className="w-[88px] shrink-0 text-faint">{label}</span>
      <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-surface-2">
        <span className="block h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
      </span>
      <span className="w-10 shrink-0 text-right font-mono text-muted">
        {value === undefined ? "—" : `${pct}%`}
      </span>
    </div>
  );
}

function SeverityBadge({ value }: { value: string }) {
  if (!value) return null;
  return <Badge tone={severityTone(value)}>严重度 {value}</Badge>;
}
function PriorityBadge({ value }: { value: string }) {
  if (!value) return null;
  return <Badge tone={priorityTone(value)}>优先级 {value}</Badge>;
}
function QualityBadge({ value }: { value: string }) {
  if (!value) return null;
  return <Badge tone="info">质量 {value}</Badge>;
}
function CategoryPill({ value }: { value: string }) {
  return <Badge tone="neutral">类型 {issueCategoryLabel(value)}</Badge>;
}

function severityTone(v: string): "err" | "warn" | "info" | "neutral" {
  const k = v.toLowerCase();
  if (k === "critical" || k === "high" || k === "s0" || k === "s1") return "err";
  if (k === "medium" || k === "s2") return "warn";
  if (k === "low" || k === "s3") return "info";
  return "neutral";
}
function priorityTone(v: string): "err" | "warn" | "info" | "neutral" {
  const k = v.toLowerCase();
  if (k === "p0" || k === "p1" || k === "high") return "err";
  if (k === "p2" || k === "medium") return "warn";
  if (k === "p3" || k === "low") return "info";
  return "neutral";
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** Builds the GitHub issue/PR html_url for a persisted subject result. */
function githubUrl(item: SubjectResult): string {
  const base = `https://github.com/${item.repositoryFullName}`;
  const kind = item.subjectType === "pr" ? "pull" : "issues";
  return `${base}/${kind}/${item.subjectNumber}`;
}
function stringArr(value: unknown): string[] {
  return Array.isArray(value) ? (value as unknown[]).filter((v): v is string => typeof v === "string") : [];
}
function arrOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}
