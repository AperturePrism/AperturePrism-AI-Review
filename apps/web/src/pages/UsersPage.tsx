import { UserIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/users", label: "用户管理", group: "system", order: 52, icon: PageIcon, render: () => <UsersPage /> }];

import { useCallback, useEffect, useState } from "react";
import { bumpCache, fetchMe, fetchUsers, setUserRoles, type UserRow } from "../lib/api";
import { RefreshCw, ShieldCheck } from "lucide-react";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { useToast } from "../components/Toast";

/**
 * 角色三态：管理员（全权）/ 只读操作员（可看不可改）/ 普通用户（基础查看）。
 * 管理员与只读互斥：设为管理员即清除只读，设为只读即清除管理员。
 */
function roleLabel(user: UserRow): string {
  if (user.isAdmin) return "管理员";
  if (user.isReadOnly) return "只读操作员";
  return "普通用户";
}

export function UsersPage() {
  const toast = useToast();
  const [users, setUsers] = useState<UserRow[]>([]);
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchMe(), fetchUsers()])
      .then(([me, rows]) => {
        setIsAdmin(me.isAdmin || me.authMethod === "bearer");
        setUsers(rows);
      })
      .catch((err: unknown) => {
        const messageText = err instanceof Error ? err.message : "failed to load users";
        setError(
          messageText.includes("403")
            ? "需要管理员权限（403）。当前账号未授予管理员角色。"
            : messageText,
        );
        setUsers([]);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  /** 更新角色位；管理员与只读互斥由调用方保证。 */
  const setRole = async (
    login: string,
    roles: { isAdmin?: boolean; isReadOnly?: boolean },
  ) => {
    setBusy(login);
    try {
      await setUserRoles(login, roles);
      toast.success(`已更新 ${login} 的角色。`);
      load();
    } catch (err) {
      toast.error(`操作失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(null);
    }
  };

  const toggleAdmin = (user: UserRow) => {
    if (user.isAdmin) {
      if (!window.confirm(`确定要移除 ${user.login} 的管理员权限吗？`)) return;
      void setRole(user.login, { isAdmin: false });
    } else {
      void setRole(user.login, { isAdmin: true, isReadOnly: false });
    }
  };

  const toggleReadOnly = (user: UserRow) => {
    if (user.isReadOnly) {
      if (!window.confirm(`确定要让 ${user.login} 恢复可写权限吗？`)) return;
      void setRole(user.login, { isReadOnly: false });
    } else {
      if (!window.confirm(`确定要把 ${user.login} 设为只读操作员吗？将无法执行任何写操作。`)) return;
      void setRole(user.login, { isAdmin: false, isReadOnly: true });
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="用户管理"
        description="GitHub OAuth 登录用户与角色（管理员 / 只读操作员）"
        actions={
          <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <Card>
          <CardHeader className="justify-between">
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-3.5 text-accent" aria-hidden="true" />
              用户列表
            </CardTitle>
            <MonoTag>{users.length}</MonoTag>
          </CardHeader>
          <CardBody className="flex flex-col gap-3">
            {users.length === 0 ? (
              <p className="text-xs text-faint">
                暂无用户。首次通过 GitHub OAuth 登录的用户会自动成为管理员。
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {users.map((user) => {
                  const busyUser = busy === user.login;
                  return (
                    <div
                      key={user.login}
                      className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-surface-2/40 px-3.5 py-3"
                    >
                      <div className="min-w-0 flex-1 basis-40">
                        <div className="truncate text-sm font-semibold text-text">{user.login}</div>
                        {user.displayName ? (
                          <div className="mt-0.5 text-xs text-faint">{user.displayName}</div>
                        ) : null}
                      </div>
                      <Badge tone={user.isAdmin ? "ok" : user.isReadOnly ? "warn" : "neutral"} dot>
                        {roleLabel(user)}
                      </Badge>
                      <div className="flex flex-wrap gap-2">
                        <Button size="sm" disabled={busyUser} onClick={() => toggleAdmin(user)}>
                          {busyUser ? "保存中…" : user.isAdmin ? "移除管理员" : "设为管理员"}
                        </Button>
                        <Button size="sm" disabled={busyUser} onClick={() => toggleReadOnly(user)}>
                          {user.isReadOnly ? "恢复可写" : "设为只读"}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <p className="text-xs leading-relaxed text-faint">
              {isAdmin
                ? "管理员可管理用户、配置与维护；只读操作员仅可登录查看（后端对所有写请求统一 403）；普通用户可登录查看并修改自身显示名。"
                : "当前账号无管理员权限，只能查看。首个 OAuth 登录用户自动成为管理员。"}
            </p>
          </CardBody>
        </Card>
      )}
    </div>
  );
}
