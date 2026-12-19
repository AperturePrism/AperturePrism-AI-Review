/**
 * 控制台页面目录：页面自己声明位置，导航和路由共享这份声明。
 * 新页面在 pages/ 中导出 consolePages，无需再修改 App。
 * 示例：export const consolePages = [{ path: '/reports', label: '报告',
 *   group: 'analysis', order: 40, icon: GridIcon, render: () => <Reports /> }];
 */
import type { ReactElement } from "react";
import type { SseState } from "../hooks/useSse";

export type PageContext = { route: string; sse: SseState };
export type PageGroup = "home" | "analysis" | "identity" | "data" | "system";
export type ConsolePage = {
  path: string;
  label: string;
  group: PageGroup;
  order: number;
  hidden?: boolean;
  icon: (props: { size?: number }) => ReactElement;
  render: (context: PageContext) => ReactElement;
};
export type NavGroup = { title?: string; items: ConsolePage[] };

const GROUPS: { key: PageGroup; title?: string }[] = [
  { key: "home" },
  { key: "analysis", title: "分析" },
  { key: "identity", title: "接入与身份" },
  { key: "data", title: "数据与运维" },
  { key: "system", title: "系统" },
];

// Vite 只扫描本目录内的页面；业务代码不会根据服务器字符串加载脚本。
const modules = import.meta.glob<{ consolePages?: ConsolePage[] }>(
  "../pages/*.tsx",
  { eager: true },
);
export const PAGES = Object.values(modules)
  .flatMap((module) => module.consolePages ?? [])
  .sort((left, right) => left.order - right.order);

// 重复路径是开发错误，启动时指出来源，避免后登记的页面悄悄覆盖旧页面。
const paths = new Set<string>();
for (const page of PAGES) {
  if (paths.has(page.path)) throw new Error(`控制台页面路径重复：${page.path}`);
  paths.add(page.path);
}

export const NAV: NavGroup[] = GROUPS.map(({ key, title }) => ({
  ...(title ? { title } : {}),
  items: PAGES.filter((page) => page.group === key && !page.hidden),
})).filter((group) => group.items.length > 0);

/**
 * 本地单机模式已实现的页面。未列出的路由（系统配置、记忆等）
 * 依赖服务器端能力，导航中隐藏并渲染统一占位页。
 * 概览依赖 /summary 与 PostgreSQL/Redis 健康检查，本地模式暂不提供。
 */
export const LOCAL_MODE_PATHS: readonly string[] = [
  "/tasks",
  "/issues",
  "/pr",
  "/analysis",
  "/repos",
  "/scan",
  "/provider",
  "/logs",
  "/local-settings",
  "/bot",
  "/backup",
  "/audit",
  "/exports",
  "/workbench",
  "/automation",
  "/labels",
  "/about",
];

/** 当前路由是否由本地服务实现（/tasks/:id、/workbench/:tab、/automation/:section 复用原页面）。 */
const LOCAL_MODE_TREE_PATHS = new Set(["/tasks", "/workbench", "/automation"]);

export function isLocalModePath(active: string): boolean {
  return LOCAL_MODE_PATHS.some(
    (path) =>
      active === path ||
      (LOCAL_MODE_TREE_PATHS.has(path) && active.startsWith(`${path}/`)),
  );
}

/**
 * 仅本地模式可见、服务器模式必须隐藏的页面。
 * 备份/审计/导出在服务器模式分别由系统配置、安全、工作台承担。
 */
const LOCAL_ONLY_PATHS = new Set([
  "/local-settings",
  "/backup",
  "/audit",
  "/exports",
]);

/** 按运行模式过滤导航；服务器模式返回除本地专属页外的完整 NAV。 */
export function navForMode(localMode: boolean): NavGroup[] {
  if (!localMode) {
    return NAV.map((group) => ({
      ...(group.title ? { title: group.title } : {}),
      items: group.items.filter((page) => !LOCAL_ONLY_PATHS.has(page.path)),
    })).filter((group) => group.items.length > 0);
  }
  return NAV.map((group) => ({
    ...(group.title ? { title: group.title } : {}),
    items: group.items.filter((page) => LOCAL_MODE_PATHS.includes(page.path)),
  })).filter((group) => group.items.length > 0);
}

/** 本地模式访问未实现路由时的统一占位。 */
export function ServerOnlyPage() {
  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-title">
          <h2>该功能仅服务器模式可用</h2>
        </div>
        <p className="state state-empty">
          当前运行在本地单机模式，该页面依赖服务器端能力。请使用左侧的本地功能，
          或切换到服务器模式后访问。
        </p>
      </section>
    </div>
  );
}

/** 本地模式访问根路径（本地暂无仪表盘）时的引导。 */
function LocalHomePage() {
  return (
    <div className="stack">
      <section className="panel">
        <div className="panel-title">
          <h2>本地单机模式</h2>
        </div>
        <p className="state state-empty">
          请从左侧选择审查队列、Issue/PR 结果、仓库、扫描、模型路由、日志或本地设置。
          本地模式暂不提供仪表盘与系统配置页面。
        </p>
      </section>
    </div>
  );
}

/** 返回页面所属的业务分组，用于顶部面包屑。 */
export function routeGroupTitle(active: string): string | undefined {
  return NAV.find((group) => group.items.some((page) => page.path === active))
    ?.title;
}

/** 路由与导航取自同一个页面声明；未知路径保持原来的关于页行为。 */
export function renderConsolePage(
  active: string,
  context: PageContext,
  localMode = false,
): ReactElement {
  if (localMode && !isLocalModePath(active)) {
    return active === "/" ? <LocalHomePage /> : <ServerOnlyPage />;
  }
  const page =
    PAGES.find((item) => item.path === active) ??
    PAGES.find((item) => item.path === "/about");
  if (!page) throw new Error("控制台缺少关于页面");
  return page.render(context);
}
