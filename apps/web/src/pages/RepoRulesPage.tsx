import { ShieldIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/repo-rules", label: "审核规则", group: "data", order: 43, icon: PageIcon, render: () => <RepoRulesPage /> }];

import { useCallback, useEffect, useRef, useState } from "react";
import {
  bumpCache,
  deleteRepoRulesFile,
  fetchRepoRulesDetail,
  fetchRepoRulesFile,
  fetchRepoRulesList,
  importRepoRulesFromUrl,
  saveRepoRulesFile,
  saveRepositorySetting,
  type RepoRulesItem,
  type RepoRulesDetail,
  type RuleFileRepoSync,
} from "../lib/api";
import { useToast } from "../components/Toast";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input, Textarea } from "../ui/input";
import { Empty as EmptyState, ErrorPanel, LoadingRows } from "../ui/states";
import { ChevronDown, ChevronRight, Link2, Plus, RefreshCw, Shield, Upload, X } from "lucide-react";
import { explainUnknown } from "../lib/errors";
import { isLocalRuntime } from "../lib/api-base";
import { GlobalRulesEditor } from "../components/GlobalRulesEditor";
import { SettingsSection } from "../components/SettingsSection";

/**
 * 仓库审核规则功能页：集中查看每个仓库的 .apertureprism/rules/ 状态，切换开关，
 * 在线增删改查规则文件，支持本地上传与从 URL 拉取导入。
 */
export function RepoRulesPage() {
  const local = isLocalRuntime();
  const toast = useToast();
  const [items, setItems] = useState<RepoRulesItem[]>([]);
  const [githubConfigured, setGithubConfigured] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(() => {
    // 保存后刷新摘要时保留已展开的仓库和其他仓库尚未保存的草稿。
    setError(null);
    fetchRepoRulesList()
      .then((result) => {
        setItems(result.items);
        setGithubConfigured(result.githubConfigured ?? true);
      })
      .catch((err: unknown) => setError(explainUnknown(err)))
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const refresh = () => {
    bumpCache();
    load();
  };

  const toggleEnabled = async (item: RepoRulesItem, next: boolean) => {
    setBusyKey(`sw-${item.id}`);
    try {
      await saveRepositorySetting(item.id, "repo_rules_enabled", next ? "true" : "false");
      bumpCache();
      toast.success(next ? "已开启该仓库审核规则" : "已关闭该仓库审核规则");
      const fresh = await fetchRepoRulesList();
      setItems(fresh.items);
    } catch (err) {
      toast.error(`保存失败：${explainUnknown(err)}`);
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="审核规则"
        description="集中管理全局审核规则、文件与链接导入，以及各仓库的规则文件。"
        actions={
          <Button disabled={loading} onClick={refresh}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新仓库列表
          </Button>
        }
      />

      <GlobalRulesEditor />

      <SettingsSection
        keys={["review_rules_global_tier"]}
        title="全局规则容量档位"
        desc="档位越高，能保存的全局规则越长；规则会完整注入每次 Issue/PR 分析，档位越高模型调用成本也越高。切换后刷新本页即可按新上限编辑与导入。"
      />

      <SettingsSection
        keys={["repo_rules_enabled"]}
        title="仓库规则全局默认"
        onSaved={refresh}
        desc={local
          ? "各仓库可以单独覆盖此开关。关闭仓库规则后，全局规则仍然生效。"
          : "此开关只控制仓库目录和外部链接规则；各仓库可以单独覆盖，关闭不影响上面的全局规则。"}
      />

      <Card>
        <CardHeader>
          <CardTitle>仓库审核规则</CardTitle>
        </CardHeader>
        <CardBody>
          <p className="text-xs leading-relaxed text-faint">
            {local
              ? "保存、导入或删除规则文件时，会同时把同一份文件同步到仓库默认分支的 .apertureprism/rules/ 目录（需要已配置 PAT 且对仓库有写权限）；同步失败只提示，不影响本机规则。每个仓库最多 10 个 .md 文件，每个文件最多 8000 字符。"
              : <>各仓库的 <code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[11px] text-muted">.apertureprism/rules/</code> 目录与规则开关；会与上面的全局规则共同应用。</>}
          </p>
        </CardBody>
      </Card>

      {error ? (
        <ErrorPanel error={error} onRetry={refresh} />
      ) : loading ? (
        <Card><LoadingRows /></Card>
      ) : items.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Shield className="size-5" aria-hidden="true" />}
            title={local ? "本机还没有仓库" : githubConfigured ? "还没有已安装的仓库" : "GitHub App 尚未配置"}
            hint={
              local ? "添加仓库或发起一次分析后，即可配置该仓库的规则。全局规则可直接保存。" : githubConfigured
                ? "在「已安装仓库」页同步仓库后，即可在此管理各仓库的审核规则"
                : "先在「GitHub 接入」页配置 GitHub App，才能管理仓库内的规则文件；全局规则不依赖 GitHub"
            }
          />
        </Card>
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((item) => (
            <RepoRulesCard
              key={item.id}
              item={item}
              busy={busyKey === `sw-${item.id}`}
              onToggle={(next) => toggleEnabled(item, next)}
              onChanged={refresh}
              toast={toast}
            />
          ))}
        </div>
      )}
    </div>
  );
}

type Toast = ReturnType<typeof useToast>;

/**
 * 规则文件写入后的提示：本机一定已保存成功，远端仓库是否同步要单独说清，
 * 避免用户以为仓库里已经有了这份规则。
 */
function notifyRuleWrite(
  toast: Toast,
  base: string,
  sync: RuleFileRepoSync | null | undefined,
) {
  if (!sync) {
    toast.success(base);
    return;
  }
  if (sync.status === "synced") {
    toast.success(`${base}，仓库文件已同步（${sync.path}）`);
    return;
  }
  if (sync.status === "failed") {
    toast.error(`${base}；写入仓库失败：${sync.reason}`);
    return;
  }
  if (sync.reason === "github_pat_missing") {
    toast.info(`${base}（未配置 GitHub PAT，仓库文件未同步）`);
    return;
  }
  if (sync.reason === "repo_file_not_found") {
    toast.info(`${base}（仓库里没有对应的规则文件）`);
    return;
  }
  toast.success(base);
}

function RepoRulesCard({
  item,
  busy,
  onToggle,
  onChanged,
  toast,
}: {
  item: RepoRulesItem;
  busy: boolean;
  onToggle: (next: boolean) => void;
  onChanged: () => void;
  toast: Toast;
}) {
  const [open, setOpen] = useState(false);
  const [detail, setDetail] = useState<RepoRulesDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // 编辑器状态
  const [editing, setEditing] = useState<{ path: string; content: string; sha?: string } | null>(null);
  const [newPath, setNewPath] = useState("");
  const [busyEdit, setBusyEdit] = useState(false);
  // 从 URL 拉取
  const [importOpen, setImportOpen] = useState(false);
  const [importUrl, setImportUrl] = useState("");
  const [importPath, setImportPath] = useState("");
  const [busyImport, setBusyImport] = useState(false);
  // 上传本地文件
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadDetail = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchRepoRulesDetail(item.id)
      .then((data) => setDetail(data))
      .catch((err: unknown) => setError(explainUnknown(err)))
      .finally(() => setLoading(false));
  }, [item.id]);

  useEffect(() => {
    if (open && detail === null && !loading && !error) loadDetail();
  }, [open, detail, loading, error, loadDetail]);

  const openEditor = async (path: string) => {
    setBusyEdit(true);
    try {
      const file = await fetchRepoRulesFile(item.id, path);
      setEditing({ path: file.path, content: file.content });
      setNewPath("");
    } catch (err) {
      toast.error(`读取失败：${explainUnknown(err)}`);
    } finally {
      setBusyEdit(false);
    }
  };

  const saveEditor = async () => {
    if (!editing) return;
    setBusyEdit(true);
    try {
      const sync = await saveRepoRulesFile(item.id, editing.path, editing.content, editing.sha);
      notifyRuleWrite(toast, "已保存规则文件", sync);
      setEditing(null);
      onChanged();
      loadDetail();
    } catch (err) {
      toast.error(`保存失败：${explainUnknown(err)}`);
    } finally {
      setBusyEdit(false);
    }
  };

  const createNew = async () => {
    const path = newPath.trim();
    if (!path) {
      toast.error("请填写规则文件名（如 hard-rules.md）");
      return;
    }
    if (files.some((file) => file.name === path)) {
      toast.error("同名规则文件已存在，请直接编辑");
      return;
    }
    setBusyEdit(true);
    try {
      const sync = await saveRepoRulesFile(item.id, path, "# 审核规则\n\n在这里编写你的仓库规则…\n");
      notifyRuleWrite(toast, "已创建规则文件", sync);
      setNewPath("");
      onChanged();
      loadDetail();
    } catch (err) {
      toast.error(`创建失败：${explainUnknown(err)}`);
    } finally {
      setBusyEdit(false);
    }
  };

  const remove = async (path: string) => {
    if (!window.confirm(`确认删除规则文件 ${path} 吗？`)) return;
    setBusyEdit(true);
    try {
      const sync = await deleteRepoRulesFile(item.id, path);
      notifyRuleWrite(toast, "已删除规则文件", sync);
      onChanged();
      loadDetail();
    } catch (err) {
      toast.error(`删除失败：${explainUnknown(err)}`);
    } finally {
      setBusyEdit(false);
    }
  };

  const doImport = async () => {
    const url = importUrl.trim();
    const path = importPath.trim();
    if (!url || !path) {
      toast.error("请填写 URL 与目标文件名");
      return;
    }
    setBusyImport(true);
    try {
      const sync = await importRepoRulesFromUrl(item.id, url, path);
      notifyRuleWrite(toast, "已从 URL 导入规则文件", sync);
      setImportOpen(false);
      setImportUrl("");
      setImportPath("");
      onChanged();
      loadDetail();
    } catch (err) {
      toast.error(`导入失败：${explainUnknown(err)}`);
    } finally {
      setBusyImport(false);
    }
  };

  const onUpload = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result ?? "");
      const baseName = file.name.endsWith(".md") ? file.name : `${file.name}.md`;
      const path = `${baseName}`;
      setEditing({ path, content });
      setNewPath("");
    };
    reader.readAsText(file);
  };

  const files = detail?.files ?? item.files ?? [];

  return (
    <Card>
      <div className="flex flex-wrap items-center gap-2.5 px-4 py-3">
        <button
          type="button"
          className="flex size-7 items-center justify-center rounded-md text-muted transition-colors hover:bg-surface-2 hover:text-text"
          onClick={() => setOpen((v) => !v)}
          aria-label={`${open ? "收起" : "展开"} ${item.fullName} 的规则`}
          aria-expanded={open}
        >
          {open ? <ChevronDown className="size-4" aria-hidden="true" /> : <ChevronRight className="size-4" aria-hidden="true" />}
        </button>
        <strong className="text-sm text-text">{item.fullName}</strong>
        {isLocalRuntime() ? (
          <Badge tone="neutral">仅本机</Badge>
        ) : item.hasRulesDir ? (
          <Badge tone="ok">有规则目录</Badge>
        ) : (
          <Badge tone="neutral">无规则目录</Badge>
        )}
        <span className="text-xs text-faint">{files.length} 个规则文件</span>
        <label className="ml-auto flex items-center gap-1.5 text-[13px] text-muted">
          <input
            type="checkbox"
            className="accent-accent"
            checked={item.enabled}
            disabled={busy}
            onChange={(e) => onToggle(e.target.checked)}
          />
          注入规则
        </label>
      </div>

      {open ? (
        <div className="flex flex-col gap-2.5 border-t border-line px-4 py-3">
          {error ? <ErrorPanel error={error} onRetry={loadDetail} /> : null}
          {loading ? <LoadingRows rows={2} /> : null}
          {!loading && detail !== null ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  className="min-w-[200px] flex-1"
                  placeholder="新规则文件名，如 hard-rules.md"
                  value={newPath}
                  onChange={(e) => setNewPath(e.target.value)}
                />
                <Button size="sm" disabled={busyEdit} onClick={createNew}>
                  <Plus className="size-3.5" aria-hidden="true" />
                  新建
                </Button>
                <Button size="sm" onClick={() => fileInputRef.current?.click()}>
                  <Upload className="size-3.5" aria-hidden="true" />
                  上传文件
                </Button>
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".md,.markdown,.txt"
                  className="hidden"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) onUpload(f);
                    e.target.value = "";
                  }}
                />
                <Button size="sm" onClick={() => setImportOpen((v) => !v)}>
                  <Link2 className="size-3.5" aria-hidden="true" />
                  从 URL 导入
                </Button>
              </div>

              {importOpen ? (
                <div className="flex flex-col gap-2 rounded-lg border border-line bg-surface-2/50 p-3">
                  <Input
                    placeholder="规则文件 URL（如 https://…/rules.md）"
                    value={importUrl}
                    onChange={(e) => setImportUrl(e.target.value)}
                  />
                  <Input
                    placeholder="目标文件名（如 imported-rules.md）"
                    value={importPath}
                    onChange={(e) => setImportPath(e.target.value)}
                  />
                  <div>
                    <Button size="sm" variant="primary" disabled={busyImport} onClick={doImport}>
                      {busyImport ? "导入中…" : "拉取并写入"}
                    </Button>
                  </div>
                </div>
              ) : null}

              {editing ? (
                <div className="flex flex-col gap-2 rounded-lg border border-accent/25 bg-accent/5 p-3">
                  <div className="flex items-center gap-2">
                    <strong className="font-mono text-xs text-text">{editing.path}</strong>
                    <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setEditing(null)}>
                      <X className="size-3.5" aria-hidden="true" />
                      取消
                    </Button>
                  </div>
                  <Textarea
                    rows={10}
                    className="w-full resize-y font-mono text-xs"
                    value={editing.content}
                    onChange={(e) => setEditing({ ...editing, content: e.target.value })}
                  />
                  <div>
                    <Button size="sm" variant="primary" disabled={busyEdit} onClick={saveEditor}>
                      {busyEdit ? "保存中…" : "保存"}
                    </Button>
                  </div>
                </div>
              ) : null}

              {files.length === 0 ? (
                <p className="text-xs text-faint">该仓库还没有规则文件，可新建、上传或从 URL 导入。</p>
              ) : (
                <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
                  {files.map((f) => (
                    <li key={f.path} className="flex items-center gap-2 px-3 py-2">
                      <span className="flex-1 font-mono text-xs text-text">{f.path}</span>
                      <Button size="sm" onClick={() => openEditor(f.path)}>
                        编辑
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-err hover:bg-err/10"
                        disabled={busyEdit}
                        onClick={() => remove(f.path)}
                      >
                        删除
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </>
          ) : null}
        </div>
      ) : null}
    </Card>
  );
}
