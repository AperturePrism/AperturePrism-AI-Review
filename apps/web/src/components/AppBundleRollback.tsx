import { useEffect, useState } from "react";
import { listAppBundles, rollbackAppBundle, type AppBundle } from "../lib/api/app-update";
import { useToast } from "./Toast";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { NoticeBanner } from "../ui/notice-banner";

const UNUSABLE_REASONS: Record<string, string> = {
  shell_too_old: "需要更新应用后才能使用",
  hash_mismatch: "存档已损坏，不能使用",
  invalid: "存档不完整，不能使用",
};

/** 回退到旧版本的内部服务：原生壳保持不变，已有数据保留。 */
export function AppBundleRollback() {
  const toast = useToast();
  const [bundles, setBundles] = useState<AppBundle[]>([]);
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    listAppBundles()
      .then((result) => setBundles(result.bundles.filter((bundle) => !bundle.current)))
      .catch(() => setBundles([]));
  }, []);

  const rollback = async (version: string) => {
    setBusy(true);
    setError("");
    try {
      await rollbackAppBundle(version);
      toast.success("已回退，正在重新加载");
    } catch (err) {
      setError(err instanceof Error ? err.message : "回退失败");
      setBusy(false);
    }
  };

  if (bundles.length === 0) return null;
  const usable = bundles.filter((bundle) => bundle.status === "compatible");
  const blocked = bundles.filter((bundle) => bundle.status === "breaking");
  const unusable = bundles.filter((bundle) => bundle.status !== "compatible" && bundle.status !== "breaking");

  return (
    <Card>
      <CardHeader>
        <CardTitle>回退到旧版本</CardTitle>
      </CardHeader>
      <CardBody className="flex flex-col gap-3">
        <p className="text-[13px] leading-relaxed text-muted">
          安卓系统不允许直接安装旧版安装包，这里只切换应用内部的服务部分，界面保持不变，现有数据全部保留。
        </p>
        {error ? <NoticeBanner tone="err">{error}</NoticeBanner> : null}
        {usable.length > 0 ? (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {usable.map((bundle) => (
              <li key={bundle.version} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="mr-auto font-mono text-[13px] text-text">{bundle.version}</span>
                {pending === bundle.version ? (
                  <>
                    <span className="text-xs text-faint">确认回退？应用会重新加载。</span>
                    <Button variant="primary" onClick={() => void rollback(bundle.version)} disabled={busy}>
                      {busy ? "回退中…" : "确认回退"}
                    </Button>
                    <Button onClick={() => setPending(null)} disabled={busy}>取消</Button>
                  </>
                ) : (
                  <Button onClick={() => setPending(bundle.version)} disabled={busy}>回退到此版本</Button>
                )}
              </li>
            ))}
          </ul>
        ) : null}
        {blocked.length > 0 ? (
          <div role="note">
            <NoticeBanner tone="warn">
              {blocked.map((bundle) => bundle.version).join("、")} 不认识现在的数据，不能直接回退。
              只能在「本地备份」里恢复一份旧备份，备份之后新增的数据会丢失。
            </NoticeBanner>
          </div>
        ) : null}
        {unusable.length > 0 ? (
          <ul className="flex flex-col divide-y divide-line rounded-lg border border-line">
            {unusable.map((bundle) => (
              <li key={bundle.version} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <span className="mr-auto font-mono text-[13px] text-text">{bundle.version}</span>
                <span className="text-xs text-faint">{UNUSABLE_REASONS[bundle.status] ?? "不可用"}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </CardBody>
    </Card>
  );
}
