import { UserIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/grants", label: "仓库授权", group: "data", order: 41, icon: PageIcon, render: () => <GrantsPage /> }];

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  bumpCache,
  deleteGrant,
  fetchGrants,
  fetchMe,
  fetchRepositories,
  fetchUsers,
  setGrant,
  type GrantAccess,
  type Repository,
  type RepoGrant,
  type UserRow,
} from "../lib/api";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Select } from "../ui/input";
import { useToast } from "../components/Toast";

const ACCESS_OPTIONS: { value: "" | GrantAccess; label: string }[] = [
  { value: "", label: "无授权" },
  { value: "view", label: "仅查看" },
  { value: "manage", label: "可管理" },
];

/**
 * 方向七：仓库可见性授权（admin）。
 * 用户 × 仓库矩阵：为每个非管理员用户配置其对每个仓库的访问等级。
 * admin 用户始终全可见/可管，不出现在矩阵里（下方列出供提示）。
 */
export function GrantsPage() {
  const toast = useToast();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [repos, setRepos] = useState<Repository[]>([]);
  const [grants, setGrants] = useState<RepoGrant[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  // repositoryId -> login -> access
  const grantMap = useMemo(() => {
    const map = new Map<string, Map<string, GrantAccess>>();
    for (const g of grants) {
      let byUser = map.get(g.repositoryId);
      if (!byUser) {
        byUser = new Map();
        map.set(g.repositoryId, byUser);
      }
      byUser.set(g.userLogin, g.access);
    }
    return map;
  }, [grants]);

  const editableUsers = useMemo(
    () => users.filter((u) => !u.isAdmin),
    [users],
  );
  const adminUsers = useMemo(
    () => users.filter((u) => u.isAdmin),
    [users],
  );

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchMe(), fetchUsers(), fetchRepositories(), fetchGrants()])
      .then(([me, rows, repoList, grantRows]) => {
        setIsAdmin(me.isAdmin || me.authMethod === "bearer");
        setUsers(rows);
        setRepos(repoList.items);
        setGrants(grantRows);
      })
      .catch((err: unknown) => {
        const messageText = err instanceof Error ? err.message : "加载失败";
        setError(
          messageText.includes("403")
            ? "需要管理员权限（403）。当前账号未授予管理员角色。"
            : messageText,
        );
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const apply = async (
    login: string,
    repositoryId: string,
    access: "" | GrantAccess,
  ) => {
    setBusy(`${login}::${repositoryId}`);
    try {
      if (access === "") {
        await deleteGrant(login, repositoryId);
      } else {
        await setGrant(login, repositoryId, access);
      }
      toast.success(
        access === ""
          ? `已移除 ${login} 的授权。`
          : `已设置 ${login} 为「${access === "manage" ? "可管理" : "仅查看"}」。`,
      );
      load();
    } catch (err) {
      toast.error(`操作失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(null);
    }
  };

  if (error) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader title="仓库授权" description="按仓库分配用户可见/可管理权限" />
        <ErrorPanel error={error} onRetry={load} />
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="仓库授权"
        description="管理每个用户对各仓库的访问：仅查看（只读）或可管理（修改设置 / 触发分析）"
        actions={
          <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {loading ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <Card>
          <CardHeader className="justify-between">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-3.5 text-accent" aria-hidden="true" />
              仓储授权矩阵
            </CardTitle>
            <MonoTag>{repos.length} 仓库</MonoTag>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {!isAdmin ? (
              <p className="text-[13px] text-faint">
                需要管理员权限（403）。当前账号未授予管理员角色，只能查看。
              </p>
            ) : repos.length === 0 ? (
              <p className="text-xs text-faint">
                暂无可授权仓库。请先在「GitHub 接入」安装并同步仓库。
              </p>
            ) : editableUsers.length === 0 ? (
              <p className="text-xs text-faint">
                暂无非管理员用户。仓库授权对管理员始终全可见/可管，无需额外配置。
              </p>
            ) : (
              <div className="overflow-x-auto rounded-lg border border-line">
                <table className="w-full min-w-[620px] text-[13px]">
                  <thead className="bg-surface-2 text-[11px] tracking-wide text-faint">
                    <tr>
                      <th className="px-3 py-2.5 text-left font-semibold">仓库</th>
                      {editableUsers.map((u) => (
                        <th key={u.login} className="min-w-[110px] px-2 py-2.5 text-center font-semibold">
                          {u.login}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {repos.map((repo) => (
                      <tr key={repo.id} className="border-t border-line">
                        <td className="px-3 py-2.5">
                          <span className="font-mono text-xs font-semibold text-text">{repo.fullName}</span>
                        </td>
                        {editableUsers.map((u) => {
                          const current = grantMap.get(repo.id)?.get(u.login) ?? "";
                          const busyKey = `${u.login}::${repo.id}`;
                          return (
                            <td key={u.login} className="px-2 py-2.5 text-center">
                              <Select
                                className="w-full min-w-[96px]"
                                value={current}
                                disabled={busy === busyKey}
                                onChange={(e) => void apply(u.login, repo.id, e.target.value as "" | GrantAccess)}
                              >
                                {ACCESS_OPTIONS.map((opt) => (
                                  <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                  </option>
                                ))}
                              </Select>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {adminUsers.length > 0 ? (
              <p className="text-xs text-faint">
                管理员（始终全可见/可管，矩阵外）：
                <span className="inline-flex flex-wrap gap-1 align-middle">
                  {adminUsers.map((u) => (
                    <Badge key={u.login} tone="info">{u.login}</Badge>
                  ))}
                </span>
              </p>
            ) : null}
            <p className="text-xs leading-relaxed text-faint">
              「仅查看」用户只能看到审核结果、任务与该仓库设置（只读）；「可管理」用户额外可修改该仓库分析设置、触发重分析。全局只读操作员在任意授权上不拥有写权限。
            </p>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
