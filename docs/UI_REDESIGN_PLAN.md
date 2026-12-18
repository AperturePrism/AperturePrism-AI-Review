# 前端 UI/UX 重写方案（待定稿）

> 状态：方案评审中 · 分支 `ui/redesign-v2`（仅本地，未推送）
> 目标：重建 `apps/web` 的视觉与交互体系，业务逻辑、接口与测试资产保持不变；
> 本地预览通过后再考虑整体替换 main。

## 0. 现状盘点

- **技术栈**：React 18 + TypeScript + Vite 5 + hash 路由（`useHashRoute`），无路由库、无状态库。
- **样式**：单文件 `src/index.css`（1364 行、约 248 个手写类名），深色默认 + `[data-theme="light"]` 覆盖；
  主色 teal→cyan→indigo，本地字体 Geist / Geist Mono / Cabinet Grotesk。
- **规模**：33 个页面、15 个 features 模块、15 个公共组件，约 2.8 万行 TS/TSX/CSS；43 个测试文件。
- **形态**：Web（服务器模式）+ Tauri 桌面 + Tauri Android（本地单机模式，手机端是一等公民）。
- **痛点**（从现有实现与反馈归纳）：
  - 手写类名多、命名不成体系，改一处样式容易牵连其他页面；没有组件层契约；
  - 顶部横幅/提示条视觉上贴边太近（作者反馈「太靠上」）；
  - 移动端仅靠抽屉侧栏，缺少为触屏设计的底部主导航与更顺手的手势/弹层；
  - 弹层、下拉、选择器等控件都是手写，可访问性与键盘交互（焦点圈、Esc、焦点陷阱）不统一；
  - 深色海军蓝背景 + 三色渐变使用偏多，信息密集页面（任务、结果、工作台）层级不够清晰。

## 1. 技术选型

### 推荐：A. Tailwind CSS v4 + Radix Primitives + 自研组件层（shadcn 思路）

| 层 | 选型 | 说明 |
| --- | --- | --- |
| 框架 | React 18 + TS + Vite 5（不变） | 不动业务逻辑、路由、SSE、API 层，风险最低 |
| 样式 | Tailwind CSS v4（`@tailwindcss/vite`）+ CSS 变量 tokens | CSS-first 配置，`@theme` 定义色板/圆角/字号；保留深/浅双主题 `[data-theme]` |
| 控件 | `radix-ui`（统一包：Dialog / AlertDialog / DropdownMenu / Popover / Tooltip / Tabs / Select / Switch / Checkbox / Accordion / ScrollArea / Separator…） | 只引原语，不引样式；自带焦点管理、Esc、aria、焦点陷阱 |
| 组件层 | `src/ui/` 自研 shadcn 风格组件（复制进仓库，不锁第三方版本） | Button / Input / Select / Dialog / Sheet / Table / Toast / Badge / Card / PageHeader / EmptyState… 样式与 tokens 统一 |
| 变体/合并 | `class-variance-authority` + `clsx` + `tailwind-merge` | 统一 variant/size API，避免类名冲突 |
| 图标 | `lucide-react`（替换手写 `icons.tsx`） | 统一 1.5px 线性图标，按需 tree-shake |
| 命令面板 | `cmdk` | 桌面端 Ctrl/⌘+K 快速跳页/搜任务；移动端不展示 |
| 图表 | 自研轻量 SVG（`Sparkline` / `BarChart` / `Donut`） | 趋势页数据量小，不引 recharts 等重库 |
| 字体 | 保留本地 Geist + Geist Mono；移除 Cabinet Grotesk | 标题统一 Geist 600/700，减少一个字体文件（约 3 个 woff2） |
| 动画 | CSS transition + Tailwind 内置 `animate-*` 少量 keyframes | Radix 自带 `data-state`，可做进出场；不引 framer-motion（Android WebView 性能） |

**离线约束**：所有依赖打包进 bundle，字体继续本地 woff2，不引 CDN / 外链图标字体，满足本地单机与受限网络环境。

### 备选
- **B. 零新依赖，重写手写 CSS + tokens**：风险最小，但弹层/选择器/可访问性都得自研，工期约 1.5–2 倍，且很难达到统一的交互质量。**不推荐作为主方案**，可作为兜底。
- **C. MUI / Ant Design**：包体大（基础组件 + 主题运行时 300KB+），默认风格同质化、定制要层层覆盖，与品牌视觉匹配度低。**不推荐**。

## 2. 设计风格

### 推荐：Prism Console（「克制的精准工具」）

参考气质：Linear / Vercel Dashboard / Raycast（深色一等公民，但浅色同样完整）。

- **色板**：中性 slate 灰阶替代现有海军蓝（`#0b1220` 蓝偏紫）；背景三层层级（`bg` / `surface` / `raised`），
  1px hairline 边框（`white/8%`），不再大面积使用半透明彩色底。
- **品牌色**：teal→cyan 渐变只出现在品牌标识、进度、主按钮 hover/焦点环与图表；indigo 只做次级语义（处理中/发布中）。
- **语义色**：ok=green、warn=amber、err=red、info=sky，统一 `tone` 体系；状态用「小圆点 + 文案」Badge 替代大色块 Pill。
- **排版**：正文 13/14px（紧凑密度，比现在降 1px）；页面标题 20px/600；大数字用 Geist Mono + `tabular-nums`；中文回退系统字体。
- **圆角/阴影**：控件 8px、卡片 12px、弹层 14px；深色靠边框和亮度分层，浅色才用轻阴影。
- **密度**：列表行高 36–40px（现在偏宽松），表格首行吸顶，筛选条一行式布局。
- **移动端**：<768px 隐藏侧栏 → 底部 5 格主导航（任务/结果/仓库/工作台/更多）+ 顶部标题栏；弹层用底部抽屉（Sheet）替代居中对话框。
- **横幅/提示条**：固定在内容区顶部内侧，增加 12px 上边距、圆角卡片化，解决「太靠上」的问题（`NoticeBanner` 组件）。
- **浅色主题**：纸面白 `#fbfcfd` + 中性灰 + 同色系边框，非简单反色。

### 备选
- **GitHub Primer 风格**：白底为主、强边框高密度表格；信息密度最高但品牌辨识弱、深色端气质一般。
- **Soft Glass**：大圆角 + 毛玻璃 + 彩色光晕；视觉讨喜但数据密集页可读性差，Android WebView 性能不达标。**不推荐**。

## 3. 组件 / 控件清单（`src/ui/`）

- 基础：`Button`、`IconButton`、`Badge`（tone/size）、`Tag`、`Avatar`、`Spinner`、`Skeleton`
- 表单：`Input`、`Textarea`、`Select`、`Combobox`、`Checkbox`、`Switch`、`RadioGroup`、`Slider`、`FormField`（label + hint + error）
- 导航：`Sidebar`、`Topbar`、`MobileTabBar`、`PageHeader`（eyebrow + 标题 + 操作区）、`Tabs`、`Breadcrumb`、`Pagination`
- 反馈：`Toast`（沿用现有 provider 接口）、`Alert`、`NoticeBanner`、`EmptyState`、`ErrorState`、`ConfirmDialog`
- 浮层：`Dialog`、`Sheet`（移动端底部抽屉）、`DropdownMenu`、`Popover`、`Tooltip`、`CommandPalette`（cmdk）
- 数据：`DataTable`（吸顶表头 + 空态）、`StatCard`、`KeyValueList`、`JsonViewer`（沿用词法高亮，换皮）、`CodeBlock`
- 图表：`Sparkline`、`TrendChart`、`BarChart`、`Donut`（纯 SVG）
- 布局：`AppShell`（侧栏 + 顶栏 + 主内容）、`Section`、`Card`、`Stack`/`Grid`

迁移期保留旧 `index.css` 供未迁移页面继续使用，新组件用 Tailwind；老类名按页面逐组替换，
最终删掉旧样式文件，避免一次性大爆炸。

## 4. 迁移与预览节奏

1. **M0 方案定稿**：确认技术选型、风格、组件清单（本轮）。
2. **M1 骨架 + 代表性页面预览（本地）**：
   - `src/ui/` 基础组件 + `AppShell`（桌面侧栏/顶栏、移动底部导航、主题切换、SSE 状态）；
   - Login / ServerSetup、Tasks 列表、TaskDetail、Workbench（含趋势图）四个代表页面新皮肤；
   - `npm run dev` 本地跑起来，给你看桌面深/浅色 + 手机宽度的截图或录屏。
3. **M2 分组迁移**：按导航分组（分析 / 接入与身份 / 数据与运维 / 系统）逐页替换，每页迁移后跑 typecheck/lint/单测；
   旧页面在迁移完成前保持可用，路由与接口不变。
4. **M3 验收**：`npm run typecheck`、`npm run lint`、`npm run test`（web 43 个测试文件全绿）、三平台构建；
   真机截图确认（Android 暗/亮色、360px 宽）。
5. **M4 合入评估**：M3 全绿后由你确认是否合回 main（如需推送也只推 `ui/redesign-v2` 分支）。

## 5. 待你拍板

1. **技术选型**：A（Tailwind v4 + Radix + 自研组件层，推荐） / B（纯手写 CSS 重写） / C（MUI 系）。
2. **设计风格**：Prism Console（推荐） / GitHub Primer / Soft Glass。
3. **预览节奏**：先做 M1（壳 + 4 个代表页面）本地预览，还是一次性把全部 33 页迁完再看。

> 默认建议：A + Prism Console + M1 先出预览。