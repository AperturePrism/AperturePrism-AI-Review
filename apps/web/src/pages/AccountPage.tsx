import { UserCircleIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/account", label: "个人设置", group: "system", order: 54, hidden: true, icon: PageIcon, render: () => <AccountPage /> }];

import { useCallback, useEffect, useState } from "react";
import { bumpCache, fetchMe, saveMe, type AccountInfo } from "../lib/api";
import { RefreshCw, Settings2 } from "lucide-react";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { useToast } from "../components/Toast";

export function AccountPage() {
  const toast = useToast();
  const [account, setAccount] = useState<AccountInfo | null>(null);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    fetchMe()
      .then((value) => {
        setAccount(value);
        setDraft(value.displayName ?? "");
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load account");
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const save = async () => {
    setBusy(true);
    try {
      const updated = await saveMe(draft);
      setAccount(updated);
      setDraft(updated.displayName ?? "");
      toast.success("显示名已保存。");
    } catch (err) {
      toast.error(`保存失败：${err instanceof Error ? err.message : err}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="个人设置"
        description="当前登录账号与个性化设置"
        actions={
          <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading || !account ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Settings2 className="size-3.5 text-faint" aria-hidden="true" />
                账号
              </CardTitle>
            </CardHeader>
            <CardBody className="flex flex-col gap-3">
              <dl className="grid grid-cols-[120px_minmax(0,1fr)] gap-x-4 gap-y-3 items-center">
                <dt className="text-xs text-faint">登录方式</dt>
                <dd>
                  {account.authMethod === "oauth" ? (
                    <Badge tone="ok" dot>GitHub OAuth</Badge>
                  ) : (
                    <Badge tone="neutral" dot>Bearer 令牌（未绑定账号）</Badge>
                  )}
                </dd>
                <dt className="text-xs text-faint">GitHub 登录名</dt>
                <dd className="font-mono text-[13px] text-text">{account.login ?? "—"}</dd>
              </dl>
              {account.authMethod === "bearer" ? (
                <p className="text-xs leading-relaxed text-faint">
                  当前使用 WebUI 访问令牌登录，未关联 GitHub 账号。用 GitHub OAuth 登录后可保存显示名等个人设置。
                </p>
              ) : null}
            </CardBody>
          </Card>

          {account.authMethod === "oauth" ? (
            <Card>
              <CardHeader><CardTitle>显示名</CardTitle></CardHeader>
              <CardBody className="flex flex-wrap items-center gap-2.5">
                <Input
                  className="min-w-0 flex-[1_1_260px]"
                  value={draft}
                  maxLength={120}
                  placeholder="自定义显示名（留空则用登录名）"
                  onChange={(event) => setDraft(event.target.value)}
                />
                <Button variant="primary" onClick={save} disabled={busy}>
                  {busy ? "保存中…" : "保存"}
                </Button>
              </CardBody>
            </Card>
          ) : null}
        </div>
      )}
    </div>
  );
}
