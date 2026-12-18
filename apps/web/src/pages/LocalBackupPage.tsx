import { ArrowPathIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本地单机模式的数据库备份页；服务器模式由系统配置页承担同样职责。 */
export const consolePages: ConsolePage[] = [
  {
    path: "/backup",
    label: "备份与恢复",
    group: "data",
    order: 60,
    icon: PageIcon,
    render: () => <LocalBackupPage />,
  },
];

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, RefreshCw, Trash2, Upload } from "lucide-react";
import { Empty, ErrorPanel, LoadingRows, fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";
import { useToast } from "../components/Toast";
import { isLocalRuntime } from "../lib/api-base";
import { fetchMe } from "../lib/api/account";
import { bumpCache } from "../lib/api/http";
import {
  createLocalBackup,
  deleteLocalBackup,
  downloadLocalBackup,
  fetchLocalBackups,
  restoreLocalBackup,
  type LocalBackupMeta,
} from "../lib/api/local-backup";

/** 与服务端 MAX_IMPORT_BYTES 对齐，避免用户选了一个注定被拒的文件。 */
const MAX_IMPORT_BYTES = 64 * 1024 * 1024;
const IMPORT_ACCEPT = ".db,application/octet-stream,application/vnd.sqlite3";

function humanSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

/**
 * 本机 SQLite 快照管理：创建、列表、下载、删除、导入恢复。
 * 写操作（创建/导入/删除）仅管理员可用，与服务端的角色限制保持一致。
 */
export function LocalBackupPage() {
  const local = isLocalRuntime();
  const toast = useToast();
  const [items, setItems] = useState<LocalBackupMeta[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState(false);
  const [pendingRestart, setPendingRestart] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const load = useCallback(() => {
    if (!local) return;
    setError(null);
    // 备份含账号与审计数据，只有管理员能查看；其他账号不请求列表。
    fetchMe()
      .catch(() => null)
      .then(async (me) => {
        const admin = me?.isAdmin === true;
        setIsAdmin(admin);
        setItems(admin ? await fetchLocalBackups() : []);
      })
      .catch((err: unknown) =>
        setError(err instanceof Error ? err.message : "读取备份列表失败"),
      );
  }, [local]);

  useEffect(() => load(), [load]);

  const create = async () => {
    setBusy(true);
    try {
      const backup = await createLocalBackup();
      toast.success(`已创建备份 ${backup.name}`);
      // 写操作后清空 GET 缓存，列表才会显示新快照。
      bumpCache();
      load();
    } catch (err) {
      toast.error(`创建备份失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(false);
    }
  };

  const download = async (name: string) => {
    try {
      await downloadLocalBackup(name);
    } catch (err) {
      toast.error(`下载失败：${err instanceof Error ? err.message : err}`);
    }
  };

  const remove = async (name: string) => {
    if (!window.confirm(`确定删除备份 ${name} 吗？此操作不可恢复。`)) return;
    setBusy(true);
    try {
      await deleteLocalBackup(name);
      toast.success(`已删除备份 ${name}`);
      bumpCache();
      load();
    } catch (err) {
      toast.error(`删除失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(false);
    }
  };

  const importFile = async (file: File) => {
    if (file.size > MAX_IMPORT_BYTES) {
      toast.error("备份文件超过 64MB 上限");
      return;
    }
    setBusy(true);
    try {
      const result = await restoreLocalBackup(file);
      setPendingRestart(true);
      toast.success(
        result.previousBackup?.name
          ? `已替换本机数据库，重启后生效（原库已另存为 ${result.previousBackup.name}）`
          : "已替换本机数据库，重启后生效",
      );
      bumpCache();
      load();
    } catch (err) {
      toast.error(`导入失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  if (!local) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          title="备份与恢复"
          description="本机 SQLite 快照备份与恢复；服务器模式的备份在「系统配置」页。"
        />
        <Card><CardBody>
          <p className="text-[13px] text-faint">本页仅 APP 内嵌本地服务模式可用；服务器模式的备份在「系统配置」页。</p>
        </CardBody></Card>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="备份与恢复"
        description="本机 SQLite 快照（<数据目录>/backups）。导入会替换当前数据库并在重启后生效。"
        actions={
          <>
            <Button variant="primary" onClick={() => void create()} disabled={busy || !isAdmin}>
              立即备份
            </Button>
            <Button onClick={() => fileRef.current?.click()} disabled={busy || !isAdmin}>
              <Upload className="size-3.5" aria-hidden="true" />
              导入备份
            </Button>
            <Button onClick={() => { setError(null); load(); }} disabled={busy}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept={IMPORT_ACCEPT}
              hidden
              aria-label="选择备份文件"
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void importFile(file);
              }}
            />
          </>
        }
      />

      {pendingRestart ? (
        <NoticeBanner tone="warn" title="需要重启">
          数据库文件已被替换。请退出并重新打开 APP，新的数据才会生效；原库已自动另存为 pre-restore 备份。
        </NoticeBanner>
      ) : null}

      {!isAdmin && items !== null ? (
        <p className="text-xs text-faint">
          备份包含账号与审计数据，仅管理员可以查看、下载和管理。
        </p>
      ) : null}

      {isAdmin ? (
        <Card>
          <CardHeader className="justify-between">
            <CardTitle>本机备份</CardTitle>
            <MonoTag>{items?.length ?? "–"} 份</MonoTag>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {error ? (
              <ErrorPanel error={error} onRetry={load} />
            ) : items === null ? (
              <LoadingRows />
            ) : items.length === 0 ? (
              <Empty title="还没有备份" hint="点击「立即备份」生成第一份一致性快照" />
            ) : (
              <div className="flex flex-col gap-2">
                {items.map((item) => (
                  <article
                    key={item.name}
                    className="flex flex-wrap items-center gap-2.5 rounded-lg border border-line bg-surface-2/40 px-3.5 py-2.5"
                  >
                    <span className="font-mono text-xs font-semibold text-text">{item.name}</span>
                    <Badge tone="neutral" className="font-mono">{humanSize(item.size)}</Badge>
                    <span className="font-mono text-xs text-faint">{fmtTime(item.createdAt)}</span>
                    <div className="ml-auto flex items-center gap-1">
                      <Button variant="ghost" size="sm" onClick={() => void download(item.name)}>
                        <Download className="size-3.5" aria-hidden="true" />
                        下载
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void remove(item.name)}
                        disabled={busy || !isAdmin}
                        aria-label={`删除备份 ${item.name}`}
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                        删除
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </CardBody>
        </Card>
      ) : null}
    </div>
  );
}
