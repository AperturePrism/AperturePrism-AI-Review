import { FolderIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/repos", label: "已安装仓库", group: "data", order: 40, icon: PageIcon, render: () => <ReposPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  ArrowRight,
  ArrowUpDown,
  FolderGit2,
  RefreshCw,
  Settings2,
  Sparkles,
} from "lucide-react";
import {
  bumpCache,
  fetchRepositories,
  fetchRepositorySettings,
  fetchRepoSubjects,
  fetchAvailableRepositories,
  saveRepositorySetting,
  syncRepositories,
  triggerManualTask,
  type Repository,
  type RepositorySettingItem,
  type RepoSubjectItem,
} from "../lib/api";
import { isLocalRuntime } from "../lib/api-base";
import { explainError, explainUnknown } from "../lib/errors";
import { enumOptionLabel } from "../lib/labels";
import { useToast } from "../components/Toast";
import { navigate } from "../hooks/useHash";
import { AUTO_MERGE_SETTING_KEYS, AutoMergePanel } from "../components/AutoMergePanel";
import { ManualReviewBatch } from "../components/ManualReviewBatch";
import { ManualMultiReview } from "../components/ManualMultiReview";
import { PageHeader } from "../ui/page-header";
import { Button, buttonVariants } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input, Select } from "../ui/input";
import { Empty, ErrorPanel, LoadingRows } from "../ui/states";
import { cn } from "../ui/cn";

/**
 * 未覆盖时的实际生效值：仓库覆盖 → 全局 → 应用默认。
 *
 * 三层都要看：只看前两层的话，全局也没配时会把「默认开启」的项显示成关闭。
 */
function effectiveBool(item: RepositorySettingItem): boolean {
  const source = item.overridden
    ? item.value
    : item.globalValue || item.defaultValue;
  return source === "true";
}

/** 单个仓库的设置面板。默认折叠：大多数仓库跟随全局，展开才拉取覆盖值，避免为每个卡片都发一次请求。 */
function RepoSettings({ repo }: { repo: Repository }) {
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<RepositorySettingItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchRepositorySettings(repo.id)
      .then((data) => {
        setItems(data.items);
        setDrafts({});
      })
      .catch((err: unknown) => {
        setError(explainUnknown(err));
        setItems(null);
      })
      .finally(() => setLoading(false));
  }, [repo.id]);

  useEffect(() => {
    if (open && items === null && !loading && !error) load();
  }, [open, items, loading, error, load]);

  const labelOf = (key: string) =>
    items?.find((item) => item.key === key)?.label ?? key;

  const save = async (key: string, value: string | null) => {
    setBusyKey(key);
    try {
      await saveRepositorySetting(repo.id, key, value);
      toast.success(
        value === null
          ? `已改为跟随全局：${labelOf(key)}`
          : `已保存仓库覆盖：${labelOf(key)}`,
      );
      const fresh = await fetchRepositorySettings(repo.id);
      setItems(fresh.items);
      setDrafts((prev) => ({ ...prev, [key]: "" }));
    } catch (err) {
      toast.error(`保存失败：${explainUnknown(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  if (!open) {
    return (
      <Button size="sm" className="mt-3 w-full justify-start" onClick={() => setOpen(true)}>
        <Settings2 className="size-3.5" aria-hidden="true" />
        分析设置
      </Button>
    );
  }

  return (
    <div className="mt-3 rounded-lg border border-line bg-surface-2/40 p-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-semibold text-text">分析设置</span>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          收起
        </Button>
      </div>
      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading || items === null ? (
        <LoadingRows rows={3} />
      ) : (
        <div className="flex flex-col">
          {items
            .filter((item) => !AUTO_MERGE_SETTING_KEYS.has(item.key))
            .map((item, index) => {
              const busy = busyKey === item.key;
              const on = effectiveBool(item);
              return (
                <div
                  key={item.key}
                  className={cn(
                    "flex flex-col gap-2 py-2.5",
                    index > 0 && "border-t border-line",
                  )}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-text">{item.label}</span>
                    {item.overridden ? (
                      <Badge tone="info">本仓库覆盖</Badge>
                    ) : (
                      <Badge tone="neutral">跟随全局</Badge>
                    )}
                  </div>
                  {item.kind === "boolean" ? (
                    <div className="flex flex-wrap items-center gap-2.5">
                      <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-label={item.label}
                        disabled={busy}
                        onClick={() => void save(item.key, on ? "false" : "true")}
                        className={cn(
                          "relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors outline-none focus-visible:ring-2 focus-visible:ring-accent/45 disabled:opacity-50",
                          on
                            ? "border-accent/50 bg-accent/80"
                            : "border-line-strong bg-surface-2",
                        )}
                        data-on={on ? "true" : "false"}
                      >
                        <span
                          aria-hidden="true"
                          className={cn(
                            "pointer-events-none block size-3.5 rounded-full bg-white shadow-sm transition-transform",
                            on ? "translate-x-[18px]" : "translate-x-[2px]",
                          )}
                        />
                      </button>
                      <span className="text-xs text-faint">
                        {busy ? "保存中…" : on ? "已开启" : "已关闭"}
                      </span>
                      {item.overridden ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void save(item.key, null)}
                        >
                          跟随全局
                        </Button>
                      ) : null}
                    </div>
                  ) : item.kind === "enum" ? (
                    <div className="flex flex-wrap items-center gap-2">
                      <Select
                        className="min-w-0 flex-[0_1_160px]"
                        value={
                          item.overridden
                            ? item.value
                            : item.globalValue || item.defaultValue || ""
                        }
                        disabled={busy}
                        onChange={(event) => void save(item.key, event.target.value)}
                      >
                        {(item.options ?? []).map((option) => (
                          <option key={option} value={option}>
                            {enumOptionLabel(item.key, option)}
                          </option>
                        ))}
                      </Select>
                      {item.overridden ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void save(item.key, null)}
                        >
                          跟随全局
                        </Button>
                      ) : null}
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        className="min-w-0 flex-[1_1_160px]"
                        placeholder={
                          item.overridden
                            ? item.value
                            : item.globalValue
                              ? `跟随全局：${item.globalValue}`
                              : "跟随全局（未设置）"
                        }
                        value={drafts[item.key] ?? ""}
                        onChange={(event) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [item.key]: event.target.value,
                          }))
                        }
                        data-lpignore="true"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void save(item.key, (drafts[item.key] ?? "").trim())
                        }
                      >
                        {busy ? "保存中…" : "保存"}
                      </Button>
                      {item.overridden ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() => void save(item.key, null)}
                        >
                          跟随全局
                        </Button>
                      ) : null}
                    </div>
                  )}
                  <p className="text-[11px] leading-relaxed text-faint">{item.hint}</p>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}

export function ReposPage() {
  // 单机模式没有 GitHub App：不显示授权同步、仓库级设置与自动合并。
  const localMode = isLocalRuntime();
  const [repos, setRepos] = useState<Repository[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  // 是否真的能用 GitHub App（含 DB 覆盖）；为 false 时把空态引导到接入页。
  const [githubConfigured, setGithubConfigured] = useState(true);

  const [triggerType, setTriggerType] = useState<"issue" | "pr">("issue");
  const [triggerRepo, setTriggerRepo] = useState<string>("");
  const [manualRepo, setManualRepo] = useState(false);
  // 单机模式：令牌能访问的仓库，作为输入框的下拉候选；拿不到就只靠手输。
  const [availableRepos, setAvailableRepos] = useState<string[]>([]);
  useEffect(() => {
    if (!localMode) return;
    fetchAvailableRepositories()
      .then(setAvailableRepos)
      .catch(() => setAvailableRepos([]));
  }, [localMode]);
  const [triggerNumber, setTriggerNumber] = useState<string>("");
  const [triggerBusy, setTriggerBusy] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);
  const [subjects, setSubjects] = useState<RepoSubjectItem[]>([]);
  const [subjectsBusy, setSubjectsBusy] = useState(false);
  const [subjectsError, setSubjectsError] = useState<string | null>(null);
  const [syncBusy, setSyncBusy] = useState(false);
  const [autoMergeRepository, setAutoMergeRepository] = useState<string | null>(null);
  const toast = useToast();
  const selectedAutoMergeRepository = repos?.find(
    (repo) => repo.id === autoMergeRepository,
  );

  const sync = async () => {
    setSyncBusy(true);
    try {
      const result = await syncRepositories();
      if (result.errors > 0) {
        // 失败时把原因讲清楚：原先直接显示 github_not_configured 这类机器码，
        // 用户无法据此知道该去哪里配置什么。
        const reasons = [
          ...new Set((result.details ?? []).map((d) => d.reason)),
        ];
        const explained = reasons.map(explainError).join("；");
        toast.error(
          explained ||
            `同步失败：${result.errors} 个安装未能同步，且未返回具体原因。`,
        );
      } else {
        toast.success(
          `已同步 ${result.synced} 个仓库（${result.installations} 个安装）${
            result.scanned ? "，已触发扫描/索引" : ""
          }`,
        );
      }
      bumpCache();
      load();
    } catch (err) {
      toast.error(explainUnknown(err));
    } finally {
      setSyncBusy(false);
    }
  };

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchRepositories()
      .then((data) => {
        setRepos(data.items);
        setGithubConfigured(data.githubConfigured ?? true);
      })
      .catch((err: unknown) => {
        setError(explainUnknown(err));
        setRepos(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  // 选择仓库/类型后，拉取最近的 open Issue / PR 供下拉选择（也可手动输入编号）。
  useEffect(() => {
    // 单机模式下仓库名是手输的，写成 owner/name 之后才去拉列表。
    if (!triggerRepo || (localMode && !/^[^/\s]+\/[^/\s]+$/.test(triggerRepo))) {
      setSubjects([]);
      setSubjectsError(null);
      setSubjectsBusy(false);
      return;
    }
    let cancelled = false;
    setSubjectsBusy(true);
    setSubjectsError(null);
    fetchRepoSubjects(triggerRepo, triggerType, 100)
      .then((items) => {
        if (!cancelled) {
          setSubjects(items);
          // 自动填入最近一条，省去手输编号。
          setTriggerNumber(items[0] ? String(items[0].number) : "");
        }
      })
      .catch((err: unknown) => {
        // 不能把加载失败伪装成「暂无条目」：用户会以为仓库真的没有 open 项，
        // 从而排查错方向。手动输入编号仍然可用。
        if (!cancelled) {
          setSubjects([]);
          setSubjectsError(explainUnknown(err));
        }
      })
      .finally(() => {
        if (!cancelled) setSubjectsBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [triggerRepo, triggerType, localMode]);

  const trigger = async () => {
    const number = Number(triggerNumber);
    if (!triggerRepo || !Number.isInteger(number) || number <= 0) {
      toast.error("请先选择仓库，再选择或填写一个正整数 Issue / PR 编号");
      return;
    }
    setTriggerBusy(true);
    try {
      const result = await triggerManualTask({
        type: triggerType,
        repositoryFullName: triggerRepo,
        subjectNumber: number,
      });
      toast.success(
        result.outcome === "requeued"
          ? `已重新入队，taskId：${result.taskId}`
          : result.outcome === "duplicate"
            ? result.taskStatus === "completed"
              ? `该版本已审核完成，无需重复触发，taskId：${result.taskId}`
              : `任务已在队列或执行中，无需重复触发，taskId：${result.taskId}`
            : `已创建任务，taskId：${result.taskId}`,
      );
    } catch (err) {
      toast.error(`触发失败：${explainUnknown(err)}`);
    } finally {
      setTriggerBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="已安装仓库"
        description="GitHub App 授权仓库及其分析任务 / 结果统计"
        actions={
          <>
            {localMode ? null : (
              <Button onClick={() => void sync()} disabled={syncBusy}>
                <ArrowUpDown className="size-3.5" aria-hidden="true" />
                {syncBusy ? "同步中…" : "同步仓库"}
              </Button>
            )}
            <Button
              onClick={() => {
                bumpCache();
                load();
              }}
              disabled={loading}
            >
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      {localMode ? null : (
        <div className="flex items-start gap-2.5 rounded-xl border border-line bg-surface px-3.5 py-3 text-xs leading-relaxed text-muted">
          <Sparkles className="mt-0.5 size-3.5 shrink-0 text-accent" aria-hidden="true" />
          <p>
            新仓库需要先授权给 GitHub App：前往「
            <button
              type="button"
              onClick={() => navigate("/github-access")}
              className="cursor-pointer text-accent underline underline-offset-2 hover:no-underline"
            >
              GitHub 接入
            </button>
            」页在「安装并授权仓库」里把目标仓库挂到本应用下；授权后回到本页点「同步仓库」即可在这里出现并纳入扫描 / 分析。
          </p>
        </div>
      )}

      <Card>
        <CardHeader className="items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>手动触发分析</CardTitle>
            <p className="mt-1 text-xs leading-relaxed text-faint">
              {localMode
                ? "审查单个对象，或多选一次性审查多个对象"
                : "审查单个对象，或多选创建持久审查批次"}
            </p>
          </div>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <p className="text-xs leading-relaxed text-muted">
            选择一个仓库后，下拉会列出它最近的 open Issue / PR（也可手动输入编号）；点击「触发分析」会绕过 Webhook，
            直接把该条目加入审查队列，分析完成后再发布评论 / Review。
          </p>
          <div className="grid gap-2 md:grid-cols-[minmax(0,1.2fr)_minmax(0,0.5fr)_minmax(0,1.4fr)_110px_auto] md:items-center">
            {localMode ? (
              <div className="flex min-w-0 gap-2">
                <Select
                  className="min-w-0 flex-1"
                  value={manualRepo ? "__manual__" : triggerRepo}
                  aria-label="审查仓库"
                  onChange={(event) => {
                    const value = event.target.value;
                    setSubjects([]);
                    setTriggerNumber("");
                    setSubjectsError(null);
                    if (value === "__manual__") {
                      setManualRepo(true);
                      setTriggerRepo("");
                    } else {
                      setManualRepo(false);
                      setTriggerRepo(value);
                    }
                  }}
                  disabled={triggerBusy || batchBusy}
                >
                  <option value="">选择仓库…</option>
                  {[...new Set([...(repos?.map((repo) => repo.fullName) ?? []), ...availableRepos])].map(
                    (fullName) => (
                      <option key={fullName} value={fullName}>
                        {fullName}
                      </option>
                    ),
                  )}
                  <option value="__manual__">手动输入…</option>
                </Select>
                {manualRepo ? (
                  <Input
                    className="min-w-0 flex-1"
                    value={triggerRepo}
                    placeholder="owner/仓库名，如 octo/demo"
                    aria-label="手动输入审查仓库"
                    autoComplete="off"
                    data-lpignore="true"
                    disabled={triggerBusy || batchBusy}
                    onChange={(event) => {
                      setSubjects([]);
                      setTriggerNumber("");
                      setSubjectsError(null);
                      setTriggerRepo(event.target.value.trim());
                    }}
                  />
                ) : null}
              </div>
            ) : (
              <Select
                className="w-full"
                value={triggerRepo}
                aria-label="审查仓库"
                onChange={(event) => {
                  setSubjects([]);
                  setTriggerNumber("");
                  setSubjectsError(null);
                  setTriggerRepo(event.target.value);
                }}
                disabled={!repos || repos.length === 0 || triggerBusy || batchBusy}
              >
                <option value="">
                  {repos && repos.length > 0 ? "选择仓库…" : "暂无可选仓库"}
                </option>
                {repos?.map((repo) => (
                  <option key={repo.id} value={repo.fullName}>
                    {repo.fullName}
                  </option>
                ))}
              </Select>
            )}
            <Select
              className="w-full"
              value={triggerType}
              aria-label="审查对象类型"
              onChange={(event) => {
                setSubjects([]);
                setTriggerNumber("");
                setSubjectsError(null);
                setTriggerType(event.target.value === "pr" ? "pr" : "issue");
              }}
              disabled={triggerBusy || batchBusy}
            >
              <option value="issue">Issue</option>
              <option value="pr">PR</option>
            </Select>
            <Select
              className="w-full"
              value={
                subjects.some((s) => String(s.number) === triggerNumber)
                  ? triggerNumber
                  : ""
              }
              onChange={(event) => setTriggerNumber(event.target.value)}
              disabled={
                !triggerRepo || subjects.length === 0 || triggerBusy || batchBusy
              }
            >
              <option value="">
                {!triggerRepo
                  ? "先选择仓库…"
                  : subjectsBusy
                    ? "加载中…"
                    : subjectsError
                      ? "列表加载失败（可手动输入编号）"
                      : subjects.length === 0
                        ? "该仓库暂无 open 条目（可手动输入编号）"
                        : "选择最近的 Issue / PR…"}
              </option>
              {subjects.map((subject) => (
                <option key={subject.number} value={String(subject.number)}>
                  #{subject.number} · {subject.title.slice(0, 40)}
                </option>
              ))}
            </Select>
            <Input
              type="number"
              min={1}
              step={1}
              placeholder="编号，如 12"
              value={triggerNumber}
              disabled={triggerBusy || batchBusy}
              onChange={(event) => setTriggerNumber(event.target.value)}
              data-lpignore="true"
            />
            <Button
              variant="primary"
              onClick={trigger}
              disabled={triggerBusy || batchBusy || !triggerRepo}
            >
              {triggerBusy ? "触发中…" : "触发分析"}
            </Button>
          </div>
          {subjectsError ? (
            <p className="text-xs text-faint">
              无法加载 Issue / PR 列表：{subjectsError} 仍可手动输入编号后触发。
            </p>
          ) : null}
          {localMode ? (
            <ManualMultiReview
              repository={triggerRepo}
              type={triggerType}
              subjects={subjects}
              loading={subjectsBusy}
              listError={subjectsError}
              disabled={triggerBusy}
              onBusyChange={setBatchBusy}
            />
          ) : (
            <ManualReviewBatch
              repository={triggerRepo}
              type={triggerType}
              subjects={subjects}
              loading={subjectsBusy}
              listError={subjectsError}
              disabled={triggerBusy}
              onBusyChange={setBatchBusy}
            />
          )}
        </CardBody>
      </Card>

      <section className="flex flex-col gap-3">
        <div className="flex items-center justify-between">
          <h2 className="text-sm font-semibold text-text">仓库</h2>
          <MonoTag>{repos?.length ?? "–"}</MonoTag>
        </div>

        {error ? (
          <ErrorPanel error={error} onRetry={load} />
        ) : loading ? (
          <LoadingRows />
        ) : !repos || repos.length === 0 ? (
          localMode ? (
            <Empty
              icon={<FolderGit2 className="size-5" aria-hidden="true" />}
              title="暂无仓库"
              hint="在上方手动触发一次分析，或在「扫描」页添加仓库后，仓库会出现在这里"
            />
          ) : githubConfigured ? (
            <Empty
              icon={<FolderGit2 className="size-5" aria-hidden="true" />}
              title="暂无可追踪仓库"
              hint="请前往「GitHub 接入」页把仓库授权给 App，再点「同步仓库」即可出现在这里"
            />
          ) : (
            <div className="flex flex-col items-center gap-3 rounded-xl border border-dashed border-line-strong bg-surface/60 px-4 py-10 text-center">
              <span className="flex size-11 items-center justify-center rounded-xl border border-line bg-surface-2 text-faint">
                <Settings2 className="size-5" aria-hidden="true" />
              </span>
              <div>
                <div className="text-sm font-semibold text-text">GitHub App 尚未配置</div>
                <p className="mx-auto mt-1 max-w-sm text-xs leading-relaxed text-muted">
                  无法访问 GitHub，因此看不到任何仓库。请先配置 App 凭据，再回到本页同步。
                </p>
              </div>
              <a href="#/github-access" className={buttonVariants({ variant: "primary" })}>
                <Settings2 className="size-3.5" aria-hidden="true" />
                前往 GitHub 接入
              </a>
            </div>
          )
        ) : (
          <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(260px,1fr))]">
            {repos.map((repo) => (
              <div
                key={repo.id}
                className="flex flex-col rounded-xl border border-line bg-surface p-4 transition-colors hover:border-line-strong"
              >
                <div className="flex items-start gap-2">
                  <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-lg border border-line bg-surface-2 text-accent">
                    <FolderGit2 className="size-3.5" aria-hidden="true" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-sm font-semibold text-text">{repo.name}</div>
                    <div className="mt-0.5 truncate font-mono text-[11px] text-faint">
                      {repo.owner}/{repo.name}
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      <Badge tone="info">{repo.taskCount} 任务</Badge>
                      <Badge tone="ok">{repo.resultCount} 结果</Badge>
                    </div>
                  </div>
                </div>
                <div className="mt-auto pt-3">
                  {localMode ? null : (
                    <>
                      <RepoSettings repo={repo} />
                      <Button
                        size="sm"
                        className="mt-2 w-full justify-start"
                        type="button"
                        onClick={() => setAutoMergeRepository(repo.id)}
                        aria-expanded={autoMergeRepository === repo.id}
                      >
                        <ArrowRight className="size-3.5" aria-hidden="true" />
                        检查通过自动合并
                      </Button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
      {selectedAutoMergeRepository ? (
        <AutoMergePanel
          key={selectedAutoMergeRepository.id}
          repo={selectedAutoMergeRepository}
          onClose={() => setAutoMergeRepository(null)}
        />
      ) : null}
    </div>
  );
}