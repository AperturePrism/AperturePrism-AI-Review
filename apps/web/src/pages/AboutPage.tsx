import { InfoIcon as PageIcon } from "../components/icons";
import type { ConsolePage } from "../lib/navigation";

/** 本页的位置与入口同处维护；导航由页面目录自动读取。 */
export const consolePages: ConsolePage[] = [{ path: "/about", label: "关于", group: "system", order: 53, icon: PageIcon, render: () => <AboutPage /> }];

import { useCallback, useEffect, useState } from "react";
import { Bug, Info, RefreshCw } from "lucide-react";
import { fetchUpdateStatus } from "../lib/api";
import { isLocalRuntime } from "../lib/api-base";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Card, CardBody, CardHeader, CardTitle } from "../ui/card";

// 构建时由 Vite 注入（vite.config.ts define），用于核验前端是否已更新到新版本。
declare const __APP_VERSION__: string;

const MODULES = [
  { name: "Webhook 接入", desc: "GitHub 事件签名校验、规范化与任务映射（M2）" },
  { name: "任务引擎", desc: "持久任务状态机、租约、幂等、重试（M3）" },
  { name: "多模型路由", desc: "统一 deadline、故障转移、用量统计（M4）" },
  { name: "Issue 分析", desc: "上下文、提示词、受限修复、幂等评论（M5）" },
  { name: "重复检测", desc: "全文 + 信号 + 向量召回，服务端裁决（M6）" },
  { name: "PR 审查", desc: "diff 解析、大小降级、断言、幂等发布（M7）" },
  { name: "WebUI + SSE", desc: "Bearer 认证、实时事件流、数据可视化（M8）" },
  { name: "QQ 渠道", desc: "NTQQ（OneBot/Satori/Milky）与官方开放平台（M10）" },
] as const;

const NOT_IN_SCOPE = [
  "Agent 专家团队 / Agent Skills",
  "Sakura 记忆管理（跨 Agent 记忆本体）",
  "多用户账号体系（当前为 Bearer 单令牌访问）",
  "由 WebUI 直接修改数据库 / 模型配置（读写走 API / 迁移）",
];

export function AboutPage() {
  // 后端运行版本（/update/status，需登录）。拿不到就显示「未知」——版本核验是辅助，
  // 不能因为接口失败把整个页面拖垮。
  const [backendVersion, setBackendVersion] = useState<string | null>(null);

  // 单机模式没有独立后端，不查询、也不显示后端版本。
  const localMode = isLocalRuntime();

  const loadBackend = useCallback(() => {
    if (localMode) return;
    fetchUpdateStatus()
      .then((status) => setBackendVersion(status.current.version || "unknown"))
      .catch(() => setBackendVersion(null));
  }, [localMode]);

  useEffect(() => {
    loadBackend();
  }, [loadBackend]);

  const frontendVersion = `v${__APP_VERSION__}`;
  const versionMismatch =
    backendVersion !== null && backendVersion !== frontendVersion;

  const links = [
    { title: "团队官网 ↗", href: "https://www.aprism.top", text: "https://www.aprism.top" },
    { title: "GitHub 仓库 ↗", href: "https://github.com/AperturePrism/AperturePrism-AI-Review", text: "AperturePrism/AperturePrism-AI-Review" },
  ];
  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            <img src="/aprism-logo.png" alt="AperturePrism" className="h-11 w-11 rounded-xl border border-line bg-surface-2 object-cover" />
            关于
          </span>
        }
        description="AperturePrism — 独立开发的 GitHub Issue 分析与 PR 审查平台"
        actions={
          localMode ? null : (
            <Button onClick={loadBackend}>
              <RefreshCw className="size-3.5" aria-hidden="true" />
              刷新
            </Button>
          )
        }
      />

      <Card>
        <CardHeader><CardTitle>功能模块</CardTitle></CardHeader>
        <CardBody>
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {MODULES.map((m) => (
              <div
                key={m.name}
                className="flex h-full flex-col rounded-lg border border-line bg-surface-2/40 p-3"
              >
                <div className="flex items-center gap-2 text-[13px] font-semibold text-text">
                  <Bug className="size-3.5 text-accent" aria-hidden="true" />
                  {m.name}
                </div>
                <p className="mt-1.5 text-xs leading-relaxed text-muted">{m.desc}</p>
              </div>
            ))}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>官网与项目</CardTitle></CardHeader>
        <CardBody>
          <div className="grid gap-3 sm:grid-cols-2">
            {links.map((l) => (
              <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="rounded-lg border border-line bg-surface-2/40 p-3 no-underline transition-colors hover:border-line-strong">
                <div className="text-[13px] font-semibold text-accent">{l.title}</div>
                <p className="mt-1.5 truncate font-mono text-xs text-muted" title={l.text}>
                  {l.text}
                </p>
              </a>
            ))}
          </div>
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>版本</CardTitle></CardHeader>
        <CardBody className="flex flex-col gap-2">
          <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-4 gap-y-2">
            <dt className="text-xs text-faint">前端构建</dt>
            <dd className="font-mono text-[13px] text-text">{frontendVersion}</dd>
            {localMode ? null : (
              <>
                <dt className="text-xs text-faint">后端运行</dt>
                <dd className="font-mono text-[13px] text-text">{backendVersion === null ? "未知" : backendVersion}</dd>
              </>
            )}
          </dl>
          {versionMismatch ? (
            <p className="text-xs leading-relaxed text-warn">
              前端（{frontendVersion}）与后端（{backendVersion}）版本不一致：
              请强刷页面（Ctrl+F5）获取最新前端；若仍不一致，请到「系统配置 → 在线更新」升级后端。
            </p>
          ) : (
            <p className="text-xs text-faint">
              若此处版本落后于最新发布，请强刷页面（Ctrl+F5）以获取最新前端。
            </p>
          )}
        </CardBody>
      </Card>

      <Card>
        <CardHeader><CardTitle>设计参考</CardTitle></CardHeader>
        <CardBody>
          <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-4 gap-y-2">
            <dt className="text-xs text-faint">总体设计</dt>
            <dd className="font-mono text-xs text-text">docs/APERTUREPRISM_AI_REVIEW_PROJECT_DESIGN.md</dd>
            <dt className="text-xs text-faint">开发计划</dt>
            <dd className="font-mono text-xs text-text">docs/APERTUREPRISM_MODULAR_DEVELOPMENT_PLAN.md</dd>
          </dl>
        </CardBody>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Info className="size-3.5 text-faint" aria-hidden="true" />
            范围说明
          </CardTitle>
        </CardHeader>
        <CardBody className="flex flex-col gap-3">
          <p className="text-xs leading-relaxed text-muted">
            对比参考项目 Sakura-AI，以下能力在本项目暂不在范围，或由更底层的机制替代，不强行伪列出页面：
          </p>
          <ul className="list-disc space-y-1 pl-5 text-xs text-muted">
            {NOT_IN_SCOPE.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        </CardBody>
      </Card>
    </div>
  );
}
