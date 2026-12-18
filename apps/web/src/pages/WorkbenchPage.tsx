/**
 * 审查工作台入口：选择仓库，进入对应主体；持久数据全部交给受认证的 HTTP API。
 * @example navigate('/workbench/findings?repository=owner%2Frepo');
 */
import { useEffect, useState } from "react";
import { ArrowRight, GitBranch, ShieldCheck } from "lucide-react";
import { ShieldIcon } from "../components/icons";
import { fetchMe, fetchRepositories } from "../lib/api";
import { isLocalRuntime } from "../lib/api-base";
import type { ConsolePage } from "../lib/navigation";
import { normalizeRepository } from "../lib/workbench";
import { WORKBENCH_TABS } from "../lib/workbench-tabs";
import { navigate, useHashRoute } from "../hooks/useHash";
import { PageHeader } from "../ui/page-header";
import { Button } from "../ui/button";
import { Badge, MonoTag } from "../ui/badge";
import { Card, CardBody } from "../ui/card";
import { Input } from "../ui/input";
import { cn } from "../ui/cn";

export const consolePages: ConsolePage[] = [
  {
    path: "/workbench",
    label: "审查工作台",
    group: "analysis",
    order: 23,
    icon: ShieldIcon,
    render: () => <WorkbenchPage />,
  },
];
const REPOSITORY_KEY = "apertureprism.workbench.repository";
function savedRepository(): string {
  try {
    return localStorage.getItem(REPOSITORY_KEY) ?? "";
  } catch {
    return "";
  }
}

export function WorkbenchPage() {
  const route = useHashRoute();
  const [repository, setRepository] = useState(() => {
    const query = new URLSearchParams(route.split("?")[1] ?? "");
    return query.get("repository") ?? savedRepository();
  });
  const [draft, setDraft] = useState(repository);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  /**
   * 本地单机模式：写操作与审批只有管理员可以执行，非管理员进入只读态。
   * 服务器模式保持原来的角色判断（由服务端逐次鉴权），这里不改行为。
   */
  const [localReadOnly, setLocalReadOnly] = useState(false);
  const tabId = (route.split("?")[0] ?? "").split("/")[2] ?? "summary";
  const selected =
    WORKBENCH_TABS.find((tab) => tab.id === tabId) ?? WORKBENCH_TABS[0];

  useEffect(() => {
    let active = true;
    fetchRepositories()
      .then((result) => {
        if (active) setSuggestions(result.items.map((item) => item.fullName));
      })
      .catch(() => {
        // 仓库列表可能暂时不可用；用户仍可显式输入已有授权仓库，不伪造选项。
      });
    return () => {
      active = false;
    };
  }, []);

  // 本地模式只有管理员能写：按 /auth/me 的真实角色决定是否只读。
  useEffect(() => {
    if (!isLocalRuntime()) return;
    let active = true;
    fetchMe()
      .then((me) => {
        if (active) setLocalReadOnly(!me.isAdmin);
      })
      .catch(() => {
        // 读不到身份时保持默认（可写），由服务端 403 兜底。
      });
    return () => {
      active = false;
    };
  }, []);

  const chooseRepository = () => {
    try {
      const normalized = normalizeRepository(draft);
      setRepository(normalized);
      setDraft(normalized);
      setError(null);
      try {
        localStorage.setItem(REPOSITORY_KEY, normalized);
      } catch {
        /* 无存储权限时本次会话仍可使用。 */
      }
      navigate(
        `/workbench/${selected?.id ?? "summary"}?repository=${encodeURIComponent(normalized)}`,
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "仓库名称无效");
    }
  };

  // 浏览器前进/后退可能带来另一个仓库，必须把正在看的范围一并切换。
  useEffect(() => {
    const value = new URLSearchParams(route.split("?")[1] ?? "").get(
      "repository",
    );
    if (!value) return;
    try {
      const normalized = normalizeRepository(value);
      setRepository(normalized);
      setDraft(normalized);
      setError(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "仓库名称无效");
    }
  }, [route]);

  return (
    <div className="wb-page flex flex-col gap-5">
      <PageHeader
        title="审查工作台"
        description="从规则、发现到质量门禁，在同一仓库范围内管理审查生命周期。"
        actions={
          <MonoTag className="px-2 py-1 text-[11px] tracking-wide">仓库工作区</MonoTag>
        }
      />

      <Card className="wb-scope" aria-label="工作台仓库范围">
        <CardBody className="p-4">
          <form
            onSubmit={(event) => {
              event.preventDefault();
              chooseRepository();
            }}
          >
            <label
              htmlFor="workbench-repository"
              className="mb-1.5 block text-xs font-medium text-muted"
            >
              当前仓库
            </label>
            <div className="wb-scope-input flex flex-wrap items-center gap-2">
              <div className="relative min-w-56 flex-1">
                <GitBranch
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-faint"
                  aria-hidden="true"
                />
                <Input
                  id="workbench-repository"
                  className="h-9 w-full pl-8 font-mono text-[13px]"
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  list="workbench-repositories"
                  placeholder="owner/repository"
                  autoCapitalize="none"
                  spellCheck={false}
                  required
                />
              </div>
              <Button type="submit" variant="primary" size="md" className="h-9">
                进入仓库
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
            <datalist id="workbench-repositories">
              {suggestions.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </form>
          <p className="wb-help mt-2.5 text-xs leading-relaxed text-faint">
            所有记录、导出和操作都限定在当前仓库；服务端逐次检查访问权限。
          </p>
          {error ? (
            <p
              className="wb-notice mt-3 rounded-lg border border-err/25 bg-err/8 px-3 py-2 text-xs text-err"
              role="alert"
            >
              {error}
            </p>
          ) : null}
        </CardBody>
      </Card>

      {/* 13 个功能页横向放不下：改成可换行的胶囊组，窄屏也不会被裁。 */}
      <nav
        className="flex flex-wrap items-center gap-1.5 rounded-xl border border-line bg-surface p-2"
        aria-label="审查工作台功能"
      >
        {WORKBENCH_TABS.map((tab) => {
          const active = selected?.id === tab.id;
          return (
            <a
              key={tab.id}
              href={`#/workbench/${tab.id}${repository ? `?repository=${encodeURIComponent(repository)}` : ""}`}
              className={cn(
                "shrink-0 rounded-lg px-2.5 py-1.5 text-[12.5px] font-medium whitespace-nowrap no-underline transition-colors hover:no-underline",
                active
                  ? "bg-accent/12 text-accent shadow-[inset_0_0_0_1px_color-mix(in_oklab,var(--rd-accent)_35%,transparent)]"
                  : "text-muted hover:bg-surface-2 hover:text-text",
              )}
              aria-current={active ? "page" : undefined}
            >
              {tab.label}
            </a>
          );
        })}
      </nav>

      {!repository ? (
        <Card className="wb-welcome">
          <CardBody className="flex flex-col items-center gap-2 px-4 py-14 text-center">
            <span className="flex size-12 items-center justify-center rounded-2xl border border-line bg-surface-2 text-accent">
              <ShieldCheck className="size-6" aria-hidden="true" />
            </span>
            <h2 className="text-base font-semibold tracking-tight text-text">
              先选择需要管理的仓库
            </h2>
            <p className="max-w-md text-[13px] leading-relaxed text-muted">
              输入上方仓库名称，查看实际策略、发现、批次和预算。首次进入时可以从创建策略开始。
            </p>
          </CardBody>
        </Card>
      ) : selected ? (
        <div key={`${repository}:${selected.id}`} className="wb-tab-content flex flex-col gap-4">
          <div className="wb-tab-heading flex flex-wrap items-end justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold tracking-tight text-text">
                {selected.label}
              </h2>
              <p className="mt-0.5 text-[13px] text-muted">{selected.description}</p>
            </div>
            <Badge tone="neutral" className="rounded-md font-mono">
              {repository}
            </Badge>
          </div>
          {localReadOnly ? (
            <p
              className="wb-notice rounded-lg border border-warn/25 bg-warn/8 px-3 py-2 text-xs text-warn"
              role="status"
            >
              当前账号不是管理员：本地单机模式下可以查看工作台记录，写操作与审批已禁用。
            </p>
          ) : null}
          {localReadOnly ? (
            <fieldset className="wb-readonly min-w-0" disabled>
              {selected.render({ repository })}
            </fieldset>
          ) : (
            selected.render({ repository })
          )}
        </div>
      ) : null}
    </div>
  );
}