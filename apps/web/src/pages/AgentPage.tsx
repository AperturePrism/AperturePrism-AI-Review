import { LayersIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/agent", label: "Agent 能力", group: "data", order: 48, icon: PageIcon, render: () => <AgentPage /> }];

import { useCallback, useEffect, useState } from "react";
import {
  bumpCache,
  fetchCapabilities,
  fetchMe,
  setExpertTeamEnabled,
  type Capabilities,
} from "../lib/api";
import { RefreshCw, Sparkles } from "lucide-react";
import { ErrorPanel, LoadingRows } from "../components/ui";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";
import { useToast } from "../components/Toast";

export function AgentPage() {
  const toast = useToast();
  const [data, setData] = useState<Capabilities | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    Promise.all([fetchMe().catch(() => null), fetchCapabilities()])
      .then(([me, capabilities]) => {
        setIsAdmin(me ? me.isAdmin || me.authMethod === "bearer" : false);
        setData(capabilities);
      })
      .catch((err: unknown) => {
        setError(err instanceof Error ? err.message : "failed to load capabilities");
        setData(null);
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => load(), [load]);

  const toggle = async () => {
    if (!data) return;
    const next = !data.enabled;
    setBusy(true);
    try {
      await setExpertTeamEnabled(next);
      toast.success(
        next ? "专家团队已启用：PR 审查将走多专家管线。" : "专家团队已停用：PR 审查恢复单模型管线。",
      );
      setData((prev) => (prev ? { ...prev, enabled: next } : prev));
    } catch (err) {
      const text = err instanceof Error ? err.message : "切换失败";
      if (text.includes("403")) toast.error("需要管理员权限（403）。");
      else toast.error(text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <Sparkles className="size-4 text-accent" aria-hidden="true" />
            Agent 专家团队
          </span>
        }
        description="Agent Skills 技能注册表与多专家编排管线：PR 审查由多位专家并行评审、主编合并"
        actions={
          <>
            {isAdmin ? (
              <Button
                variant={data?.enabled ? "danger" : "primary"}
                onClick={toggle}
                disabled={busy || loading || !data}
              >
                {busy ? "切换中…" : data?.enabled ? "停用专家团队" : "启用专家团队"}
              </Button>
            ) : null}
            <Button onClick={() => { bumpCache(); load(); }} disabled={loading}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          </>
        }
      />

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>专家团队状态</CardTitle>
          <Badge tone={data?.enabled ? "ok" : "neutral"} dot>
            {data?.enabled ? "已启用" : "已停用"}
          </Badge>
        </CardHeader>
        <CardBody>
          <p className="text-xs leading-relaxed text-muted">
            启用后，PR 审查任务会为每位适用专家并行调用模型，再由主编（lead）把各专家结论合并为最终审查报告；
            需先在模型路由中配置 <span className="font-mono text-text">expert_review</span> 角色策略，否则 worker 降级使用{" "}
            <span className="font-mono text-text">pr_review</span> 候选。
            {!isAdmin ? "（切换需要管理员权限）" : ""}
          </p>
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>技能目录</CardTitle>
          <span className="text-xs text-faint">{data?.skills.length ?? "–"} skills</span>
        </CardHeader>
        <CardBody>
          {error ? (
            <ErrorPanel error={error} onRetry={load} />
          ) : loading ? (
            <LoadingRows />
          ) : !data || data.skills.length === 0 ? (
            <p className="text-xs text-faint">暂无技能</p>
          ) : (
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]">
              {data.skills.map((skill) => (
                <div key={skill.id} className="rounded-lg border border-line bg-surface-2/40 p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold text-text">{skill.name}</span>
                    <Badge tone={skill.appliesTo === "pr" ? "info" : "neutral"} className="rounded-md font-mono">
                      {skill.appliesTo}
                    </Badge>
                  </div>
                  <p className="mt-2 text-xs leading-relaxed text-muted">{skill.description}</p>
                  <div className="mt-2 font-mono text-[11px] text-faint">{skill.id}</div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader className="justify-between">
          <CardTitle>专家团队</CardTitle>
          <span className="text-xs text-faint">{data?.experts.length ?? "–"} experts</span>
        </CardHeader>
        <CardBody>
          {error ? (
            <ErrorPanel error={error} onRetry={load} />
          ) : loading ? (
            <LoadingRows />
          ) : !data || data.experts.length === 0 ? (
            <p className="text-xs text-faint">暂无专家</p>
          ) : (
            <div className="grid gap-3 [grid-template-columns:repeat(auto-fill,minmax(280px,1fr))]">
              {data.experts.map((expert) => (
                <div key={expert.id} className="rounded-lg border border-line bg-surface-2/40 p-3.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[13px] font-semibold text-text">{expert.name}</span>
                    <Badge tone={expert.appliesTo === "pr" ? "info" : "neutral"} className="rounded-md font-mono">
                      {expert.appliesTo}
                    </Badge>
                  </div>
                  <div className="mt-2 font-mono text-[11px] text-faint">{expert.id}</div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
