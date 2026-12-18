import { DatabaseIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/vector", label: "向量存储", group: "data", order: 44, icon: PageIcon, render: () => <VectorPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchIndexStatus,
  fetchVectorStats,
  rebuildIndex,
  triggerIndexRun,
  type IndexPassSummary,
  type VectorStats,
} from "../lib/api";
import { RefreshCw } from "lucide-react";
import { ErrorPanel, LoadingRows, fmtTime } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { StatCard } from "../ui/stat";
import { explainUnknown } from "../lib/errors";
import { useToast } from "../components/Toast";

export function VectorPage() {
  const [stats, setStats] = useState<VectorStats | null>(null);
  const [index, setIndex] = useState<IndexPassSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [triggering, setTriggering] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);
  const toast = useToast();

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchVectorStats(), fetchIndexStatus().catch(() => null)])
      .then(([statsData, indexData]) => {
        setStats(statsData);
        setIndex(indexData?.lastPass ?? null);
      })
      .catch((err: unknown) => {
        setError(explainUnknown(err));
        setStats(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const runIndex = async () => {
    setTriggering(true);
    try {
      await triggerIndexRun();
      toast.success("已触发索引，index-worker 将尽快开始一轮扫描。");
      // GET 有 5 秒缓存，不失效的话延迟刷新会读到旧状态，用户以为没生效。
      bumpCache();
      setTimeout(load, 4000);
    } catch (err) {
      toast.error(`触发失败：${explainUnknown(err)}`);
    } finally {
      setTriggering(false);
    }
  };

  const runRebuild = async () => {
    if (!window.confirm("确定要清空并重建全部向量索引吗？此操作将重新扫描所有仓库。")) return;
    setRebuilding(true);
    try {
      await rebuildIndex();
      toast.success("已清空索引并触发重建，index-worker 将重新扫描全部仓库。");
      bumpCache();
      setTimeout(load, 4000);
    } catch (err) {
      toast.error(`重建失败：${explainUnknown(err)}`);
    } finally {
      setRebuilding(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="向量存储 & 数据库"
        description="重复 Issue 检测的向量索引（issue_documents）与 Embedding 状态"
        actions={
          <>
            <Button variant="primary" onClick={runIndex} disabled={triggering || rebuilding}>
              {triggering ? "触发中…" : "开始索引"}
            </Button>
            <Button onClick={runRebuild} disabled={rebuilding || triggering}>
              {rebuilding ? "重建中…" : "重建索引"}
            </Button>
            <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      {error ? (
        <ErrorPanel error={error} onRetry={load} />
      ) : loading || !stats ? (
        <Card><CardBody><LoadingRows /></CardBody></Card>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
            <StatCard value={stats.documents} label="已索引文档" tone="accent" />
            <StatCard value={stats.withEmbedding} label="含向量" tone="info" />
            <StatCard value={stats.withSignals} label="含信号特征" tone="violet" />
            <StatCard value={stats.repositoryCoverage} label="覆盖仓库" tone="ok" />
            <StatCard value={stats.embeddingConfigured ? "on" : "off"} label="Embedding 引擎" tone={stats.embeddingConfigured ? "ok" : "err"} />
          </div>

          <Card>
            <CardHeader><CardTitle>Embedding 配置</CardTitle></CardHeader>
            <CardBody className="flex flex-col gap-3">
              <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-4 gap-y-2.5 items-center">
                <dt className="text-xs text-faint">模型</dt>
                <dd className="font-mono text-[13px] text-text">{stats.embeddingModel}</dd>
                <dt className="text-xs text-faint">维度</dt>
                <dd className="font-mono text-[13px] text-text">2048</dd>
                <dt className="text-xs text-faint">最近索引</dt>
                <dd className="font-mono text-[13px] text-text">{stats.lastIndexedAt ? fmtTime(stats.lastIndexedAt) : "尚未索引"}</dd>
                <dt className="text-xs text-faint">状态</dt>
                <dd>
                  {stats.embeddingConfigured ? (
                    <Badge tone="ok" dot>已启用</Badge>
                  ) : (
                    <Badge tone="err" dot>未配置（需 EMBEDDING_BASE_URL / API_KEY）</Badge>
                  )}
                </dd>
              </dl>
              <p className="text-xs leading-relaxed text-faint">
                pgvector 2048 维先于 ANN 索引上限（2000），当前以精确顺序扫描召回，规模较小时可接受。
              </p>
            </CardBody>
          </Card>

          <Card>
            <CardHeader><CardTitle>最近索引轮次</CardTitle></CardHeader>
            <CardBody>
              {index ? (
                <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-4 gap-y-2.5">
                  <dt className="text-xs text-faint">轮次</dt>
                  <dd className="font-mono text-[13px] text-text">#{index.pass}{index.rebuild ? "（重建）" : ""}</dd>
                  <dt className="text-xs text-faint">完成时间</dt>
                  <dd className="font-mono text-[13px] text-text">{fmtTime(index.finishedAt)}</dd>
                  <dt className="text-xs text-faint">耗时</dt>
                  <dd className="font-mono text-[13px] text-text">{(index.durationMs / 1000).toFixed(1)}s</dd>
                  <dt className="text-xs text-faint">扫描仓库</dt>
                  <dd className="font-mono text-[13px] text-text">{index.repos}（索引 {index.indexed} 条 · 未变化跳过 {index.skippedUnchanged} · 新向量 {index.embedded}）</dd>
                  <dt className="text-xs text-faint">错误</dt>
                  <dd>
                    {index.errors.length === 0 ? (
                      <Badge tone="ok" dot>无</Badge>
                    ) : (
                      <ul className="list-disc pl-5">
                        {index.errors.map((item, i) => <li key={i} className="font-mono text-xs text-err">{item}</li>)}
                      </ul>
                    )}
                  </dd>
                </dl>
              ) : (
                <p className="text-xs text-faint">尚未完成任何索引轮次（index-worker 启动或触发后刷新）。</p>
              )}
            </CardBody>
          </Card>
        </div>
      )}
    </div>
  );
}
