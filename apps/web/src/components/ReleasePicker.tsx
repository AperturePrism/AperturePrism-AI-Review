import { useEffect, useRef, useState } from "react";
import { fetchReleases, type ReleaseList } from "../lib/api";
import { fmtTime } from "./ui";

/** 比较两个版本号（含预发布后缀），a 比 b 新返回正数。 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre = ""] = v.replace(/^v/, "").replace(/\+.*$/, "").split(/-(.*)/s);
    return { nums: core.split(".").map((n) => Number(n) || 0), pre: pre ? pre.split(".") : [] };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    const p = x.pre[i];
    const q = y.pre[i];
    if (p === undefined) return -1;
    if (q === undefined) return 1;
    const pn = /^\d+$/.test(p);
    const qn = /^\d+$/.test(q);
    if (pn && qn && Number(p) !== Number(q)) return Number(p) - Number(q);
    if (pn !== qn) return pn ? -1 : 1;
    if (!pn && !qn && p !== q) return p > q ? 1 : -1;
  }
  return 0;
}

interface Props {
  current: string | undefined;
  includePrerelease: boolean;
  /** 正在更新或有更新任务未确认时不允许再切换。 */
  busy: boolean;
  onSwitch: (version: string) => void;
}

/** 查看各版本更新日志，并切换到指定版本（含回退到旧版本）。 */
export function ReleasePicker({ current, includePrerelease, busy, onSwitch }: Props) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<ReleaseList | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!open) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setLoading(true);
    setError("");
    fetchReleases(includePrerelease, controller.signal)
      .then((next) => { if (!controller.signal.aborted) setList(next); })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(err instanceof Error ? err.message : "获取版本列表失败");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, includePrerelease]);

  const sameAsCurrent = (version: string) =>
    Boolean(current) && compareVersions(version, current ?? "") === 0;

  return (
    <details className="update-logs" style={{ marginTop: 12 }} open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="text-faint" style={{ fontSize: 13, cursor: "pointer" }}>切换版本与更新日志</summary>
      {loading ? <p className="text-faint" style={{ fontSize: 12 }}>正在获取版本列表…</p> : null}
      {error ? <p className="text-faint" role="alert" style={{ fontSize: 12 }}>{error}</p> : null}
      {list && !list.notesAvailable ? (
        <p className="text-faint" style={{ fontSize: 12 }}>暂时无法获取更新日志，仍可切换版本。</p>
      ) : null}
      {list ? (
        <ul className="events">
          {list.releases.map((release) => {
            const isCurrent = sameAsCurrent(release.version);
            const older = Boolean(current) && compareVersions(release.version, current ?? "") < 0;
            return (
              <li key={release.version} style={{ display: "block" }}>
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <b className="font-mono">{release.version}</b>
                  {isCurrent ? <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium border-ok/25 bg-ok/10 text-ok">当前版本</span> : null}
                  {release.prerelease ? <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] leading-4 font-medium border-warn/25 bg-warn/10 text-warn">预发布</span> : null}
                  {release.publishedAt ? <span className="text-faint" style={{ fontSize: 12 }}>{fmtTime(release.publishedAt)}</span> : null}
                  <span style={{ flex: 1 }} />
                  {confirming === release.version ? (
                    <>
                      <button className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-transparent bg-accent text-accent-fg hover:bg-accent/90" disabled={busy} onClick={() => { setConfirming(null); onSwitch(release.version); }}>
                        确认切换
                      </button>
                      <button className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong border-transparent bg-transparent text-muted hover:bg-surface-2 hover:text-text" onClick={() => setConfirming(null)}>取消</button>
                    </>
                  ) : (
                    <button className="inline-flex h-8 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg border px-3 text-[13px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-50 cursor-pointer border-line bg-surface-2 text-text hover:bg-raised hover:border-line-strong" disabled={busy || isCurrent} onClick={() => setConfirming(release.version)}>
                      {older ? "回退到此版本" : "切换到此版本"}
                    </button>
                  )}
                </div>
                {confirming === release.version ? (
                  <p className="text-faint" style={{ margin: "6px 0 0", fontSize: 12 }}>
                    {older
                      ? "这是较旧的版本，数据库不会随之回退，部分功能可能无法使用。更新前会先自动备份。"
                      : "更新前会先自动备份，过程中服务会短暂重启。"}
                  </p>
                ) : null}
                {release.notes ? (
                  <details style={{ marginTop: 6 }}>
                    <summary className="text-faint" style={{ fontSize: 12, cursor: "pointer" }}>查看更新日志</summary>
                    <pre className="rounded-lg border border-line bg-surface-2" style={{ maxHeight: 220, marginTop: 8, whiteSpace: "pre-wrap" }}>{release.notes}</pre>
                    {release.url ? (
                      <a className="text-faint" style={{ fontSize: 12 }} href={release.url} target="_blank" rel="noreferrer">在 GitHub 查看</a>
                    ) : null}
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </details>
  );
}
