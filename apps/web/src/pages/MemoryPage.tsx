import { SparkleIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/memory", label: "记忆管理", group: "data", order: 46, icon: PageIcon, render: () => <MemoryPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  createRepoMemory,
  deleteRepoMemory,
  fetchMe,
  fetchRepoMemory,
  fetchRepositories,
  triggerMemoryConsolidation,
  type RepoMemoryItem,
  type RepoMemoryKind,
  type Repository,
} from "../lib/api";
import { fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input, Select, Textarea } from "../ui/input";
import { Segmented } from "../ui/segmented";
import { StatCard } from "../ui/stat";
import { Empty, ErrorPanel, LoadingRows } from "../ui/states";
import { RefreshCw, Sparkles, Trash2 } from "lucide-react";
import { explainUnknown } from "../lib/errors";
import { useInfiniteScroll } from "../hooks/useInfiniteScroll";
import { useToast } from "../components/Toast";

const KIND_LABEL: Record<string, string> = {
  reflection: "反思",
  rule: "规则",
  knowledge: "知识",
};

const KIND_TONE: Record<string, "info" | "ok" | "violet"> = {
  reflection: "info",
  rule: "ok",
  knowledge: "violet",
};

const SOURCE_LABEL: Record<string, string> = {
  issue_analysis: "Issue 分析",
  pr_review: "PR 审查",
  consolidation: "合并沉淀",
  manual: "手动写入",
};

export function MemoryPage() {
  const toast = useToast();
  const [items, setItems] = useState<RepoMemoryItem[]>([]);
  const [counts, setCounts] = useState({ reflection: 0, rule: 0, knowledge: 0 });
  const [nextOffset, setNextOffset] = useState<number | undefined>(undefined);
  const [repos, setRepos] = useState<Repository[]>([]);
  const [repoFilter, setRepoFilter] = useState("");
  const [kindFilter, setKindFilter] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  // 新增规则/知识表单（issue #32：手动写入审核规则，bot 分析/审查时参考）。
  const [draft, setDraft] = useState({
    kind: "rule" as "rule" | "knowledge",
    title: "",
    content: "",
    repositoryId: "",
  });

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([
      fetchMe().catch(() => null),
      fetchRepoMemory({
        repositoryId: repoFilter || undefined,
        kind: (kindFilter || undefined) as RepoMemoryKind | undefined,
      }),
      fetchRepositories().catch(() => null),
    ])
      .then(([me, list, repoData]) => {
        setIsAdmin(me ? me.isAdmin || me.authMethod === "bearer" : false);
        setItems(list.items);
        setCounts(list.counts);
        setNextOffset(list.nextOffset);
        setRepos(repoData?.items ?? []);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load memory");
        setItems([]);
      })
      .finally(() => setLoading(false));
  }, [repoFilter, kindFilter]);

  useEffect(() => load(), [load]);

  const loadMore = async () => {
    // 没有在飞标志时，IntersectionObserver 会用同一个 offset 重复发起请求，
    // 结果被重复追加。
    if (nextOffset === undefined || loadingMore) return;
    setLoadingMore(true);
    try {
      const list = await fetchRepoMemory({
        repositoryId: repoFilter || undefined,
        kind: (kindFilter || undefined) as RepoMemoryKind | undefined,
        offset: nextOffset,
      });
      // 按 id 去重，避免服务端分页边界或重复触发导致同一条出现两次。
      setItems((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...list.items.filter((item) => !seen.has(item.id))];
      });
      setNextOffset(list.nextOffset);
    } catch (err) {
      toast.error(`加载失败：${explainUnknown(err)}`);
    } finally {
      setLoadingMore(false);
    }
  };

  const hasMore = nextOffset !== undefined;
  const sentinelRef = useInfiniteScroll({
    hasMore,
    loading: loadingMore,
    onLoadMore: () => {
      void loadMore();
    },
  });

  const consolidate = async () => {
    setBusy("consolidate");
    try {
      const result = await triggerMemoryConsolidation();
      toast.success(`合并完成：处理 ${result.repositories} 个仓库，沉淀 ${result.rules} 条规则/知识。`);
      load();
    } catch (err) {
      toast.error(`合并失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(null);
    }
  };

  const remove = async (item: RepoMemoryItem) => {
    if (!window.confirm(`确定要删除记忆「${item.title.slice(0, 40)}」吗？`)) return;
    setBusy(item.id);
    try {
      await deleteRepoMemory(item.id);
      toast.success(`已删除「${item.title.slice(0, 40)}」。`);
      load();
    } catch (err) {
      toast.error(`删除失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(null);
    }
  };

  const create = async () => {
    const title = draft.title.trim();
    const content = draft.content.trim();
    if (!title || !content) {
      toast.error("请填写标题与内容");
      return;
    }
    setBusy("create");
    try {
      await createRepoMemory({
        kind: draft.kind,
        title,
        content,
        ...(draft.repositoryId ? { repositoryId: draft.repositoryId } : {}),
      });
      toast.success(
        `已写入${draft.kind === "rule" ? "规则" : "知识"}「${title.slice(0, 40)}」，bot 后续分析/审查会参考它。`,
      );
      setDraft({ kind: "rule", title: "", content: "", repositoryId: "" });
      load();
    } catch (err) {
      toast.error(`写入失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(null);
    }
  };

  const repoName = (id: string | null) => {
    if (!id) return "全局";
    const repo = repos.find((r) => r.id === id);
    return repo ? repo.fullName : "未知仓库";
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="记忆管理"
        description="仓库记忆：从 Issue 分析与 PR 审查中沉淀的反思、规则与知识"
        actions={
          <>
            {isAdmin ? (
              <Button variant="primary" onClick={consolidate} disabled={busy === "consolidate" || loading}>
                <Sparkles className="size-3.5" aria-hidden="true" />
                {busy === "consolidate" ? "合并中…" : "触发合并"}
              </Button>
            ) : null}
            <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      {isAdmin ? (
        <Card>
          <CardHeader className="flex-col items-start gap-1">
            <CardTitle className="flex items-center gap-2">
              <Sparkles className="size-3.5 text-faint" aria-hidden="true" />
              新增规则 / 知识
            </CardTitle>
            <span className="text-xs text-faint">
              手动写入审核规则或仓库知识，bot 后续的 Issue 分析 / PR 审查会参考
            </span>
          </CardHeader>
          <CardBody className="flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <Select
                className="w-[110px] shrink-0"
                value={draft.kind}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, kind: event.target.value as "rule" | "knowledge" }))
                }
                title="记忆类型"
              >
                <option value="rule">规则</option>
                <option value="knowledge">知识</option>
              </Select>
              <Select
                className="w-[190px] shrink-0"
                value={draft.repositoryId}
                onChange={(event) =>
                  setDraft((prev) => ({ ...prev, repositoryId: event.target.value }))
                }
                title="适用仓库（留空 = 全局）"
              >
                <option value="">全局（所有仓库）</option>
                {repos.map((repo) => (
                  <option key={repo.id} value={repo.id}>{repo.fullName}</option>
                ))}
              </Select>
              <Input
                className="min-w-[220px] flex-1"
                placeholder="标题，如：本项目禁止直接改数据库 schema"
                value={draft.title}
                onChange={(event) => setDraft((prev) => ({ ...prev, title: event.target.value }))}
              />
            </div>
            <Textarea
              rows={3}
              className="w-full resize-y"
              placeholder="内容，如：schema 变更必须先生成正式 Drizzle migration，再提交。"
              value={draft.content}
              onChange={(event) => setDraft((prev) => ({ ...prev, content: event.target.value }))}
            />
            <div className="flex justify-end">
              <Button variant="primary" onClick={create} disabled={busy === "create"}>
                {busy === "create" ? "写入中…" : "写入记忆"}
              </Button>
            </div>
          </CardBody>
        </Card>
      ) : null}

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading ? (
        <Card><LoadingRows /></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <StatCard label="反思" value={counts.reflection} tone="info" />
            <StatCard label="规则" value={counts.rule} tone="ok" />
            <StatCard label="知识" value={counts.knowledge} tone="violet" />
          </div>

          <Card>
            <CardHeader className="justify-between gap-3">
              <CardTitle className="flex items-center gap-2">
                <Sparkles className="size-3.5 text-faint" aria-hidden="true" />
                记忆条目
              </CardTitle>
              <Badge tone="neutral" className="font-mono">{items.length}</Badge>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  className="w-[200px] max-w-full"
                  value={repoFilter}
                  onChange={(event) => setRepoFilter(event.target.value)}
                  aria-label="按仓库筛选"
                >
                  <option value="">全部仓库</option>
                  {repos.map((repo) => (
                    <option key={repo.id} value={repo.id}>{repo.fullName}</option>
                  ))}
                </Select>
                <Segmented
                  ariaLabel="按类型筛选"
                  value={kindFilter}
                  onChange={setKindFilter}
                  options={[
                    { value: "", label: "全部类型" },
                    { value: "reflection", label: KIND_LABEL.reflection ?? "反思" },
                    { value: "rule", label: KIND_LABEL.rule ?? "规则" },
                    { value: "knowledge", label: KIND_LABEL.knowledge ?? "知识" },
                  ]}
                />
              </div>

              {items.length === 0 ? (
                <Empty
                  title="暂无记忆"
                  hint="完成 Issue 分析或 PR 审查后会自动沉淀反思；管理员可点击「触发合并」将其合并为规则/知识。"
                />
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full text-[13px]">
                    <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                      <tr>
                        <th className="px-3 py-2 text-left font-medium">时间</th>
                        <th className="px-3 py-2 text-left font-medium">类型</th>
                        <th className="px-3 py-2 text-left font-medium">标题</th>
                        <th className="px-3 py-2 text-left font-medium">内容预览</th>
                        <th className="px-3 py-2 text-left font-medium">仓库</th>
                        <th className="px-3 py-2 text-left font-medium">来源</th>
                        {isAdmin ? <th className="px-3 py-2 text-right font-medium">操作</th> : null}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-line">
                      {items.map((item) => (
                        <tr key={item.id} className="align-top hover:bg-surface-2/50">
                          <td className="px-3 py-2.5 font-mono text-xs whitespace-nowrap text-muted">{fmtTime(item.createdAt)}</td>
                          <td className="px-3 py-2.5">
                            <Badge tone={KIND_TONE[item.kind] ?? "neutral"}>
                              {KIND_LABEL[item.kind] ?? item.kind}
                            </Badge>
                          </td>
                          <td className="px-3 py-2.5 font-medium text-text">
                            {item.title}
                            {item.kind === "reflection" && item.consolidated ? (
                              <Badge tone="neutral" className="ml-1.5">已合并</Badge>
                            ) : null}
                          </td>
                          <td className="max-w-[320px] px-3 py-2.5 text-xs text-muted">
                            {item.content.length > 120 ? `${item.content.slice(0, 120)}…` : item.content}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-xs text-muted">{repoName(item.repositoryId)}</td>
                          <td className="px-3 py-2.5">
                            <Badge tone="neutral">{SOURCE_LABEL[item.sourceType ?? ""] ?? item.sourceType ?? "—"}</Badge>
                          </td>
                          {isAdmin ? (
                            <td className="px-3 py-2.5 text-right">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="text-err hover:bg-err/10"
                                disabled={busy === item.id}
                                onClick={() => remove(item)}
                              >
                                <Trash2 className="size-3.5" aria-hidden="true" />
                                {busy === item.id ? "删除中…" : "删除"}
                              </Button>
                            </td>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              {hasMore ? (
                <div ref={sentinelRef} className="py-2 text-center text-xs text-faint">
                  向下滚动加载更多
                </div>
              ) : null}

              <p className="text-[11px] leading-relaxed text-faint">
                {isAdmin
                  ? "反思（reflection）来自每次完成的 Issue 分析 / PR 审查；合并 Agent 定期（每 10 分钟）把未合并反思提炼为规则/知识，并回灌进后续分析上下文。手动写入的规则/知识（consolidated=true）立即生效，无需等待合并。"
                  : "当前账号无管理员权限，只能查看；写入规则/知识、合并与删除需要管理员。"}
              </p>
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
