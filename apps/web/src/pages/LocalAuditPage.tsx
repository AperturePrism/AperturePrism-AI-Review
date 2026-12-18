import { ListIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本地单机模式的管理员操作审计页（服务器模式在「安全」页内）。 */
export const consolePages: ConsolePage[] = [
  {
    path: "/audit",
    label: "操作审计",
    group: "data",
    order: 61,
    icon: PageIcon,
    render: () => <LocalAuditPage />,
  },
];

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { RefreshCw, Search } from "lucide-react";
import { Empty, ErrorPanel, LoadingRows, fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { Input } from "../ui/input";
import { isLocalRuntime } from "../lib/api-base";
import { fetchMe } from "../lib/api/account";
import { bumpCache } from "../lib/api/http";
import { fetchLocalAuditLog, type LocalAuditPage } from "../lib/api/local-audit";

const PAGE_SIZE = 20;

/** date 输入（YYYY-MM-DD）→ 当天 00:00 的 ISO；结束日按当天 23:59:59 处理。 */
function dayStart(value: string): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function dayEnd(value: string): string | undefined {
  if (!value) return undefined;
  const parsed = new Date(`${value}T23:59:59.999Z`);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
}

function detailText(detail: Record<string, unknown>): string {
  const entries = Object.entries(detail);
  if (entries.length === 0) return "—";
  return entries
    .map(([key, value]) =>
      `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`,
    )
    .join(" · ");
}

/**
 * 审计列表：分页 + 操作者/动作/时间筛选。
 * 审计表只对管理员开放（服务端 403），非管理员这里直接给出提示、不发请求。
 */
export function LocalAuditPage() {
  const local = isLocalRuntime();
  const [page, setPage] = useState<LocalAuditPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [loading, setLoading] = useState(true);
  const [offset, setOffset] = useState(0);
  const [actor, setActor] = useState("");
  const [action, setAction] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");

  const load = useCallback(
    (nextOffset: number) => {
      if (!local) return;
      setLoading(true);
      setError(null);
      fetchLocalAuditLog({
        limit: PAGE_SIZE,
        offset: nextOffset,
        ...(actor.trim() ? { actor: actor.trim() } : {}),
        ...(action.trim() ? { action: action.trim() } : {}),
        ...(dayStart(from) ? { since: dayStart(from) as string } : {}),
        ...(dayEnd(to) ? { until: dayEnd(to) as string } : {}),
      })
        .then((result) => {
          setPage(result);
          setOffset(nextOffset);
          setDenied(false);
        })
        .catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes("403")) setDenied(true);
          else setError(message);
          setPage(null);
        })
        .finally(() => setLoading(false));
    },
    [action, actor, from, local, to],
  );

  useEffect(() => {
    if (!local) return;
    let disposed = false;
    fetchMe()
      .then((me) => {
        if (disposed) return;
        if (me && me.isAdmin !== true) {
          setDenied(true);
          setLoading(false);
          return;
        }
        load(0);
      })
      .catch(() => {
        if (!disposed) load(0);
      });
    return () => {
      disposed = true;
    };
  }, [local, load]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    bumpCache();
    load(0);
  };

  if (!local) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          title="操作审计"
          description="本机写操作留痕；服务器模式的审计在「安全管理」页。"
        />
        <Card><CardBody>
          <p className="text-[13px] text-faint">本页仅 APP 内嵌本地服务模式可用；服务器模式的审计在「安全」页。</p>
        </CardBody></Card>
      </div>
    );
  }

  if (denied) {
    return (
      <div className="flex flex-col gap-5">
        <PageHeader
          title="仅管理员可见"
          description="操作审计包含全机写操作记录，仅管理员可查看。"
        />
        <Card><CardBody>
          <p className="text-[13px] text-faint">操作审计包含全机写操作记录，只有管理员可以查看。</p>
        </CardBody></Card>
      </div>
    );
  }

  const total = page?.total ?? 0;
  const hasPrev = offset > 0;
  const hasNext = page?.nextOffset !== undefined;

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="操作审计"
        description="本机写操作留痕：任务创建、仓库、模型、设置、机器人、备份与登录。"
        actions={
          <Button onClick={() => { bumpCache(); load(offset); }} disabled={loading}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            刷新
          </Button>
        }
      />

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>筛选</CardTitle>
          <MonoTag>{page === null ? "–" : `${total} 条`}</MonoTag>
        </CardHeader>
        <CardBody>
          <form className="flex flex-wrap items-center gap-2" onSubmit={submit}>
            <div className="relative min-w-[170px] flex-[1_1_200px]">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden="true" />
              <Input
                className="pl-8"
                type="text"
                value={actor}
                onChange={(event) => setActor(event.target.value)}
                placeholder="操作者（如 local）"
                aria-label="操作者"
              />
            </div>
            <Input
              className="min-w-[170px] flex-[1_1_200px]"
              type="text"
              value={action}
              onChange={(event) => setAction(event.target.value)}
              placeholder="动作（如 backup.create）"
              aria-label="动作"
            />
            <Input
              className="w-auto"
              type="date"
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              aria-label="起始日期"
            />
            <Input
              className="w-auto"
              type="date"
              value={to}
              onChange={(event) => setTo(event.target.value)}
              aria-label="结束日期"
            />
            <Button variant="primary" type="submit" disabled={loading}>
              查询
            </Button>
          </form>
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>审计记录</CardTitle>
          <span className="text-xs text-faint tabular-nums">
            {page === null ? "–" : `${offset + 1}-${offset + page.items.length}`}
          </span>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          {error ? (
            <ErrorPanel error={error} onRetry={() => load(offset)} />
          ) : loading ? (
            <LoadingRows />
          ) : page === null || page.items.length === 0 ? (
            <Empty title="暂无记录" hint="完成一次写操作后即可在此看到留痕" />
          ) : (
            <div className="flex flex-col gap-2">
              {page.items.map((item) => (
                <article key={item.id} className="rounded-lg border border-line bg-surface-2/40 px-3.5 py-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="neutral" className="font-mono">{item.action}</Badge>
                    <span className="font-mono text-xs font-semibold text-text">{item.target ?? "—"}</span>
                    <span className="text-xs text-muted">{item.actor}</span>
                    <span className="ml-auto font-mono text-xs text-faint">{fmtTime(item.createdAt)}</span>
                  </div>
                  <p className="mt-1.5 text-xs text-faint">
                    {detailText(item.detail)} · ip {item.ip ?? "—"}
                  </p>
                </article>
              ))}
            </div>
          )}
          <div className="flex justify-end gap-2 border-t border-line pt-3">
            <Button onClick={() => load(Math.max(0, offset - PAGE_SIZE))} disabled={!hasPrev || loading}>
              上一页
            </Button>
            <Button onClick={() => load(page?.nextOffset ?? offset)} disabled={!hasNext || loading}>
              下一页
            </Button>
          </div>
        </CardBody>
      </Card>
    </div>
  );
}
