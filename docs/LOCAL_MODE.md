# 本地单机模式（APP / 无服务器）

本地单机模式把 API 运行时、SQLite 数据库和后台任务全部放进 APP：Android 端由 Tauri 启动内嵌 Node，监听 `127.0.0.1`，WebView 与同机浏览器共用同一个 HTTP 服务。**本地模式可以真实完成 Issue 分析与 PR 审查**（调用模型并写回 GitHub），不是只读骨架。

## 架构

| 层 | 服务器模式 | 本地单机模式 |
| --- | --- | --- |
| 数据库 | PostgreSQL + pgvector | SQLite（`<dataDir>/app.db`），WAL |
| 向量检索 | pgvector 余弦相似度 | FTS5 trigram + 关键词召回（可用 `EMBEDDING_*` 落库，但不做向量裁决） |
| 事件 | Redis Pub/Sub + SSE | 进程内 EventBus + `GET /events/poll` 轮询 |
| 任务租约 | Redis 租约 + 常驻 worker | SQLite 任务表租约 + APP 内定时器 |
| GitHub | GitHub App / OAuth | Personal Access Token（`GITHUB_PAT`） |
| 模型 | 多 provider 路由 | OpenAI 兼容网关（`LOCAL_LLM_*` 或 SQLite 中的 provider/角色策略） |
| 触发方式 | Webhook 自动触发 + 手动 | 手动触发 + scan worker 定时发现；Webhook 返回 404 |

进程链路：

```
Tauri (Rust)
  └─ 拉起 nativeLibraryDir/libnode.so
       └─ assets/local-server.mjs
            ├─ 127.0.0.1:37901..37910（端口占用时顺延）
            ├─ SQLite 迁移 + 任务队列
            ├─ analysis / scan / index 定时 worker（真实 handler）
            ├─ HTTP API（任务/结果/仓库/模型/扫描/日志）
            └─ runtime.json / backend.log（写在 dataDir）
```

前端通过 Tauri 命令 `local_api_base` 取得实际端口；基地址优先级为：用户手动设置 > 本地服务端口 > `VITE_API_BASE_URL`（桌面端未启动本地服务时不会采用本地端口）。

## 首次使用

1. **准备 PAT**：GitHub → Settings → Developer settings → Personal access tokens，至少授予目标仓库的 `repo`（读 Issue/PR、拉 diff、发评论）权限。APP 内打开「本地设置」填入即可（加密存 SQLite）；手动运行服务时也可用 `GITHUB_PAT` 环境变量，DB 优先于环境变量。
2. **配置模型**：两种方式任选
   - 环境变量：`LOCAL_LLM_BASE_URL`（需含 `/v1`）、`LOCAL_LLM_MODEL`、可选 `LOCAL_LLM_API_KEY`；
   - 打开 APP 后 `POST /providers`（或 WebUI 模型设置页）保存 provider 基址、模型与密钥，会写入 SQLite 的 `provider_accounts` / `model_role_policies`，优先于环境变量。
3. **添加仓库**：`POST /repositories {"fullName":"owner/name"}`。
4. **触发分析/审查**：`POST /tasks/manual {"repositoryFullName":"owner/name","number":12,"taskType":"issue_analysis"}`（PR 用 `pr_review`）。
5. **查看结果**：`GET /tasks/:id`、`GET /results?type=issue&limit=20`、`GET /events/poll?cursor=`。

未配置 PAT 或模型时，任务会以 `configuration_missing` 失败并记录原因，不会写入伪造结果。

### 没有服务器时直接使用（Android「跳过」）

APP 首次启动会先尝试拉起内嵌服务；内嵌 Node 首次启动失败（迁移较慢、进程异常退出等）时会停在「服务器地址」页。所有 APP 平台都会在「保存并继续」下方提供「跳过（无需服务器，使用本机服务）」：

1. 重新读取内嵌服务地址；
2. 仍取不到时由原生壳重启内嵌服务（`restart_local_server`）后再读一次；
3. 成功后直接进入控制台，以本机所有者身份使用，不需要账号密码，也不需要任何外部服务器；
4. 仍失败时保留错误提示，建议填写服务器地址或彻底退出 APP 后重试；桌面等没有内嵌服务的平台也会显示该入口，点击后直接提示填写地址。

> 入口不依赖 UA 判断平台：个别 Android WebView 的 UA 不含 `Android`，按 UA 隐藏会导致「服务器地址」页没有任何出口。Android 专属功能（应用内更新、服务包回退等）的平台判断也改为启动时调用原生壳的 `app_platform` 命令（返回 `android` / `desktop`），旧壳没有该命令时才回退到 UA。

> 本地服务启动失败时，错误提示下方会提供「查看诊断信息」，内容是原生壳返回的失败原因与 `backend.log` 末尾 4KB。内嵌 Node 依赖 `libc++_shared.so`，Android 的 linker 默认不搜索应用的 nativeLibraryDir，因此 Rust 启动子进程时会把该目录加入 `LD_LIBRARY_PATH`；否则 Node 会在加载动态库时直接退出，表现为一直等不到 `READY`。子进程的 `TMPDIR`/`HOME` 也指向应用数据目录，避免 Android 没有 `/tmp` 导致写临时文件失败。

## HTTP API

除 `/health/live` 外全部要求 `Authorization: Bearer <AP_AUTH_TOKEN>`；所有请求校验 `Host` 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`（DNS rebinding 防护）；写接口仅接受 `application/json`，请求体上限 64KB。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health/live`、`/health/ready` | 存活 / SQLite 就绪 |
| GET | `/auth/me` | 当前身份（持 `AP_AUTH_TOKEN` 为本机所有者，持登录会话为对应用户） |
| POST | `/auth/github/device`、`/auth/github/poll` | GitHub 设备码登录：先取验证码，用户在 GitHub 授权后轮询换取会话令牌（免鉴权，仍校验 Host） |
| GET | `/users` | 用户列表（仅管理员） |
| POST | `/users/update`、`/users/delete` | 修改角色（`admin` / `member` / `readonly`）、删除用户（仅管理员） |
| POST | `/auth/logout` | 204；登录会话同时作废 |
| GET | `/integrations/status` | PAT / 模型 / embedding 是否已配置（不回显密钥） |
| POST | `/integrations/github` | 保存 GitHub PAT（加密存 `system_settings`）；不回显明文 |
| GET | `/runtime/status` | 三个 worker 的 `enabled`、`runs`、`lastStartedAt`、`lastFinishedAt`、`lastRunAt`、`lastError` |
| GET | `/integrations/status` | PAT / 模型 / embedding 是否已配置（不回显密钥） |
| GET | `/events/poll?cursor=&limit=` | 增量拉取任务事件 |
| POST | `/tasks/manual` | 手动触发 issue 分析 / PR 审查 |
| GET | `/tasks`、`/tasks/:id` | 任务列表 / 详情（含结果与发布记录） |
| GET | `/results?type=issue\|pr&limit&offset`、`/results/:type/:number` | 结果查看 |
| GET/POST/PATCH | `/repositories`、`/repositories/:id` | 仓库列表、添加、启用开关 |
| GET/POST | `/providers`、`/providers/delete` | 模型账号与角色策略；密钥永不回显 |
| POST | `/setup/models`、`/setup/provider` | 模型页的列表探活与账号保存（与服务器模式同路径，前端复用同一套调用） |
| GET/PUT/DELETE | `/label-rules` | 标签配置：规则存本机；Issue 分析完成后按规则加模型建议给 GitHub Issue 打标签，打标签失败不影响分析结果 |
| GET/PUT | `/scans/config` | 仓库扫描配置 |
| GET | `/scans/runs` | 最近扫描记录 |
| GET | `/logs` | 最近任务事件 / 失败诊断 |
| GET/PUT | `/settings` | 分析设置（Issue / PR / 检查通过自动合并 / 自动修复开关 `auto_fix_enabled`）读写 |
| GET/PUT | `/repo-rules/global` | 读取和保存全局审核规则，保存时校验内容指纹，版本冲突返回 409 |
| POST | `/repo-rules/global/from-url` | 从公开链接预览全局规则，确认保存后才生效 |
| GET | `/repo-rules`、`/repo-rules/:id` | 查看各仓库的规则开关和本机文件列表 |
| GET/PUT/DELETE | `/repo-rules/:id/file` | 读取、保存或删除本机规则文件 |
| POST | `/repo-rules/:id/from-url` | 从公开链接导入本机仓库规则文件 |
| PUT | `/repositories/:id/settings` | 设置 `repo_rules_enabled`，传入 `null` 恢复全局默认 |
| GET/POST | `/api/automation` | 审查自动化：规则、运行、审批、报告、事件派发（动作与前端调用与服务器模式一致） |
| GET/POST | `/api/workbench` | 审查工作台：摘要、策略、基线、发现、报告、门禁 |
| GET/PUT | `/bot/config`、`/bot/status`、`/bot/enable` | 机器人接入配置、连接状态与启停（APP 内直连 OneBot 11 / Satori / Milky / QQ 官方） |

## 审核规则

本机所有者或管理员可从「数据与运维 → 审核规则」或「分析设置」顶部的「前往『审核规则』」进入同一页面。全局规则及各仓库的 Markdown 文件保存在本机 SQLite 中，不读写 GitHub 仓库的规则目录。每个仓库最多保存 10 个文件，每个文件最多 8000 字符。

新任务会将生效的规则随 Issue 分析、PR 审查和专家团队请求发送给所选模型。仓库开关优先于全局默认，关闭后仍使用全局规则。链接导入保存的是当时的文本，后续分析不会重新抓取链接。

## 账号与角色

- **本机所有者**：持有 APP 启动时生成的 `AP_AUTH_TOKEN`，等同管理员，不依赖任何账号配置。
- **GitHub 登录**：在 GitHub 创建 OAuth App 并勾选 Device Flow，把 Client ID 填到设置项 `oauth_client_id`（或环境变量 `GITHUB_OAUTH_CLIENT_ID`），不需要 Client Secret 和回调地址。登录成功后换成本地会话令牌（30 天有效），GitHub 令牌不保存。
- **使用方式**：目前以 API 为主，WebUI 暂无登录与用户管理入口。
- **角色**：管理员可做所有操作；成员可查看并手动触发分析 / 审查；只读用户只能查看。新登录的用户默认只读，由管理员通过 `/users/update` 调整。

## 能力边界（对比服务器模式）

| 能力 | 服务器模式 | 本地单机模式 |
| --- | --- | --- |
| Issue 分析（结构化分级 + 评论） | ✅ Webhook / 手动 | ✅ 手动 / scan 入队 |
| PR 审查（diff + findings + Review） | ✅ | ✅ 手动 / scan 入队；Review 绑定 head SHA |
| 检查通过自动合并 | ✅ 全局 + 仓库覆盖 | ✅ 全局默认（读取已有仓库覆盖）；head 检查全部通过且可合并时按方法合并，跳过原因写入任务事件 |
| 重复检测 | ✅ 全文 + 信号 + pgvector 裁决 | 关键词索引与召回；**不做 RAG 裁决** |
| 仓库记忆 | ✅ 反思沉淀 + 合并回灌 | ✅ 每次成功的分析/审查写入反思，攒够 5 条由模型合并为规则/知识并回灌后续提示词（无单独的管理页面）。每攒够 5 条反思会多一次模型调用用于合并，已沉淀内容会随提示词一起发送，略增 token 用量 |
| Agent Skills / 专家团队 | ✅ | ✅ PR 审查支持：在设置中开启 `agent_team_enabled` 后，多位专家并行审查再由主编合并，沿用 pr_review 的模型；团队流程失败时自动回落单次模型调用。Issue 分析仍为单次调用 |
| 自动修复（自动化动作 `findings.transition`） | ✅ | ✅ 规则可把发现置为 `fixed` / `acknowledged` / `false_positive` 等并写回 SQLite 审查结果；**默认关闭**，需在设置里开启 `auto_fix_enabled`；发现处置与审批只有管理员可执行 |
| 自动合并 | ✅ | ✅ 检查通过自动合并（全局默认 + 仓库覆盖）；自动化动作 `merge.request` 先求工作台门禁（`fail` 不合并），再沿用同一套合并逻辑；无 PAT 返回 409 |
| Workbench 自动化（规则 / 运行 / 审批 / 报告 / 发现） | ✅ | ✅ `/workbench`（摘要、策略、基线、发现、报告、门禁）与 `/automation`（规则、运行、审批、报告）复用同一套页面；发现读写走本地 SQLite 审查结果，其余记录存本地文件快照；写操作与审批仅管理员 |
| 扫描 | ✅ WebUI 配置 + 独立 scan-worker | ✅ 简化版：按仓库配置发现最近 open Issue/PR（单页 ≤100 条） |
| 实时事件 | SSE | 轮询 `/events/poll` |
| GitHub 登录 / 多用户 / 角色权限 | ✅ OAuth + 管理员 | ✅ 本机所有者用 `AP_AUTH_TOKEN`（管理员）；其他人用 GitHub 设备码登录，角色分管理员 / 成员 / 只读，新用户默认只读 |
| Webhook 自动触发 | ✅ | ❌ 返回 404 |
| QQ 机器人（OneBot 11 / Satori / Milky / 官方 api-v2） | ✅ 独立进程 | ✅ APP 内直连，指令 `/analyze`、`/review`、`/help` 触发本地任务 |
| 导出 SARIF、备份/审计页面 | ✅ | ✅ 结果页可导出 SARIF（`/results/pr/:number/sarif?repository=…&revision=…`，Issue 结果无行号会返回 400）；备份/恢复 `/backup*`（仅管理员，备份含账号与审计数据）；审计日志 `/audit`（仅管理员） |
| 部署依赖 | PostgreSQL + Redis + 多个常驻进程 | 单进程 + SQLite，无外部依赖 |

### 机器人权限与安全

本地机器人默认拒绝任何命令，启用前必须显式配置访问范围：

- **允许仓库（必填）**：启用（`PUT /bot/config` 的 `enabled=true` 或 `POST /bot/enable` 的 `start`）时至少要配置一个 `owner/repo`，否则返回 `repositories_required`。命令中的仓库必须命中该列表，否则回复拒绝原因且不入队。
- **允许用户（`allowedUsers`，可选）**：QQ 号 / openid / satori user id 列表（去重，最多 200 个）。留空表示允许该群/会话内任何人，但仍受允许仓库限制；填写后只有列表内的发送者可以下发命令，其余请求直接拒绝。
- **可信群**：机器人可创建本地分析 / 审查任务，请只把它加入可信群或私聊，不要把机器人放进公开群。
- **指令冷却**：同一发送者 + 仓库 + 指令 10 秒内重复请求只回执「操作过于频繁」，不会重复入队。
- **地址校验**：配置的 `gatewayUrl` / `baseUrl` 不允许内嵌凭据（`//user:pass@` 或 `access_token` / `token` / `password` 查询参数），读取配置时这些参数会脱敏为 `***`；凭据请使用独立的 accessToken / AppSecret 字段（加密存储）。

## 本地自动化与工作台

本地单机模式挂载了与服务器模式相同的自动化 / 工作台 HTTP 处理器，前端页面（`#/automation/*`、`#/workbench/*`）直接复用，不需要另写一套接口。

- **数据目录**：规则、运行、审批、报告在 `<数据目录>/automation`；策略、基线、批次、预算、报告、门禁在工作台文件快照 `<数据目录>/workbench`。`<数据目录>` 即下表的数据目录（Android 为 `app_data_dir`，手动运行为 `~/.apertureprism`）。发现（finding）不落在这些文件里，而是直接读写 SQLite 的 `subject_results`：置为 `fixed` 等状态会写回最新一次审查结果的 finding 上，结果页与工作台读到同一份数据。
- **权限**：读操作（摘要、规则/运行/审批列表、报告、发现、门禁试算）对管理员、成员、只读用户都开放；写操作（建/改规则、派发事件、重试运行、审批、发现处置、策略/基线维护）只有管理员可以执行，`AP_AUTH_TOKEN`（本机所有者）视为管理员。非管理员页面上的写按钮为禁用态，接口侧再返回 403 / 404 兜底。
- **默认关闭项**：自动修复 `auto_fix_enabled` 默认 `false`。未开启时自动化规则的 `findings.transition` 想置为 `fixed` 会让这一步失败并给出 `auto_fix_disabled`（HTTP 409 语义）说明，不会静默改数据。服务器模式不读取该开关。
- **可用动作**：`audit.record`、`approval.request`、`report.create`、`finding.transition`（自动修复），以及本地补充的 `review.enqueue`（按事件主体把 PR 审查 / Issue 分析排进本地 SQLite 任务队列，重复请求按 dedupeKey 去重）与 `merge.request`（先求工作台门禁，`fail` 时跳过；否则用已保存的 PAT 沿用检查通过自动合并）。
- **依赖**：不需要 Redis / PostgreSQL；自动化与工作台的写动作需要系统里有 `flock`（Linux util-linux、Android toybox 自带；Windows / macOS 手动运行时需自行提供），缺失时写动作返回 503 `lock_unavailable`，读接口不受影响。

## 数据目录与备份

| 环境 | 默认位置 |
| --- | --- |
| Android APP | Tauri `app_data_dir()`（由 Rust 通过 `AP_DATA_DIR` 注入） |
| 手动运行（Windows） | `%USERPROFILE%\.apertureprism` |
| 手动运行（Linux/macOS） | `~/.apertureprism` |

目录内容：`app.db`（含会话/任务/结果/PAT 与模型密钥密文）、`runtime.json`、`backend.log`、`credential.key`（未提供 `CREDENTIAL_MASTER_KEY` 时自动生成并持久化，用于加解密上述密钥）、`local-server.mjs`（Rust 从安装包写出）。POSIX 下目录收紧为 `0700`、数据库与密钥文件 `0600`。

备份/迁移：

1. 退出 APP（确保 SQLite 完成 WAL checkpoint、无写入）；
2. 复制整个数据目录（至少 `app.db`，如存在同时复制 `app.db-wal` / `app.db-shm`）；
3. 恢复时把文件放回同一路径并重新启动，迁移会在启动时自动补齐；
4. 数据库含凭据密文与 API token，备份文件按敏感数据保管。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AP_RUNTIME` | `server` | `local` 时允许不配 Redis；Webhook/OAuth 路由返回 404 |
| `AP_DATA_DIR` | `~/.apertureprism` | 本地服务数据目录 |
| `AP_PORT` / `LOCAL_SERVER_PORT` | `37901` | 仅监听 `127.0.0.1`，APP 内由 Tauri 协商注入 |
| `AP_AUTH_TOKEN` | 空 | APP 启动时生成的一次性 Bearer token；手动运行可留空 |
| `GITHUB_PAT` | 空 | GitHub Personal Access Token；PAT 模式不换取 installation token |
| `LOCAL_LLM_BASE_URL` | 空 | OpenAI 兼容地址，需包含 `/v1` |
| `LOCAL_LLM_API_KEY` | 空 | 本地/自建网关的密钥（可空） |
| `LOCAL_LLM_MODEL` | 空 | 默认模型名 |
| `MODEL_CONNECT_TIMEOUT_MS` | `30000` | 模型网关单个地址的连接超时（毫秒，上限 120000）。域名解析出多个地址时按 IPv4 优先逐个尝试；IPv6 无出口的环境下调大可给地址切换留出时间 |
| `EMBEDDING_BASE_URL` / `EMBEDDING_API_KEY` / `EMBEDDING_MODEL` | 空 | 可选；配置后 index worker 会写入 embedding |
| `AP_ANALYSIS_INTERVAL_MS` | `5000` | 分析轮询间隔 |
| `AP_SCAN_INTERVAL_MS` | `60000` | 扫描间隔 |
| `AP_INDEX_INTERVAL_MS` | `300000` | 索引间隔 |

> `DATABASE_URL` / `REDIS_URL` 只属于 server 模式的 `apps/api` 与各 worker；内嵌的 `local-server` 不读取它们。若要在 local 模式下手动运行 `apps/api`（而非内嵌服务），仍需按 server 模式提供 PostgreSQL 连接，当前不支持把 `apps/api` 跑在 SQLite 上。

## 手动运行本地服务

```bash
npm ci
npm run build:local-server
AP_DATA_DIR=/tmp/aprism-data AP_AUTH_TOKEN=dev-token node apps/web/src-tauri/assets/local-server.mjs
```

启动成功会输出 `READY <port>`，并写入 `runtime.json`。后续请求需带 `Authorization: Bearer dev-token`。

## 构建 Android APK

前置：Node 22、JDK 17、Android SDK/NDK、Rust `aarch64-linux-android` 目标，以及 Node 22 arm64 产物（`node-android-arm64` artifact，由 `.github/workflows/node-android.yml` 生成）。

```bash
npm ci
npm run build:local-server
node scripts/android-spike.mjs   # 安装 libnode.so，补 extractNativeLibs / network_security_config
cd apps/web && npm run app:android:init
cd apps/web && npm run app:android:build
```

CI 的 Android job 会按 fork main 最近一次成功的 node-android 构建取产物。设备上验证：

1. 安装 APK 并启动；
2. 浏览器访问 `http://127.0.0.1:37901/health/live`；
3. 返回 `{"ok":true,...}` 即本地服务已就绪。

## 应用内更新（Android）

「本地设置」页的「应用更新」会检查 GitHub Release 里的新版本，下载 arm64 安装包后唤起系统安装界面覆盖安装，原有设置和数据保留。

- 只把**发行版标题含 `app`** 的发布当作 APP 更新（标题缺省时退回 tag 判断，`app-v*` 标签即满足）；标题不含 `app` 的网页发布即使附带 APK 也不会出现在 APP 更新里。

- 下载地址只取自 GitHub 的发布信息；大小与 SHA-256（GitHub 提供时）校验通过才会交给安装器；
- 首次使用需要允许本应用「安装未知应用」，应用会自动打开对应的系统设置页；
- 拉起系统安装界面前会先比对「已安装 APK」与「待安装 APK」的签名证书：不一致时直接提示需要先导出备份、卸载旧版本再装，而不是让系统只弹一个「应用未安装」（`apk_signature_mismatch`）；
- 只有管理员可以下载并安装；
- 接口：`GET /app-update/check?current=<版本>&prerelease=true|false`、`POST /app-update/download`，以及启动自更新用的 `GET /app-update/manifest?current=<版本>`、`POST /app-update/manifest/download`（均需本地服务令牌）。

**覆盖安装要求新旧安装包签名一致。** CI 默认用每次构建临时生成的 debug 密钥签名，不同版本之间会提示「与已安装的应用冲突」。发布前请在仓库 secrets 配置固定密钥：`ANDROID_KEYSTORE_BASE64`（keystore 文件的 base64）、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`，可选 `ANDROID_KEY_PASSWORD`；打 `app-v*` 标签的发布构建缺少它们会直接失败；CI 把它们解码成密钥文件，并以环境变量 `ANDROID_KEYSTORE_FILE`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD` 交给 `scripts/android-spike.mjs`，脚本检测到后就用它给 APK 签名；手动触发的测试构建没有提供时只给出警告。另可设置仓库变量 `ANDROID_CERT_SHA256`（证书指纹），构建后会校验 APK 指纹，不一致即失败，防止换错密钥。密钥文件要离线备份两份，丢失后老用户只能卸载重装。

分发包同时带 v1(JAR) 与 v2/v3 签名：AGP 8 在 `minSdk >= 24` 时默认只写 v2/v3，APK 里没有 `META-INF` 证书条目，华为 HarmonyOS 的安装器会直接报「该安装包未包含任何证书」，所以 CI 在收集产物后用 `apksigner` 重新签一次并显式打开 v1/v2/v3。按设备 ABI 选包——手机用 `app-arm64-debug.apk`，armeabi-v7a 设备用 `app-arm-debug.apk`，`x86`/`x86_64` 包只用于模拟器（这些包内没有可执行的 Node 运行时，本地服务起不来）。

已安装的旧版本（临时密钥）无法被覆盖安装，系统会提示签名冲突。这些用户请先在「本地备份」导出数据，卸载后装新版并导入备份，之后才能用应用内更新。没有 sha256 摘要的安装包不会被应用内更新采用。

### 启动自更新（版本清单 latest.json）

APP 启动时、**在「服务器地址」页与登录页之前**先读一次发布清单，有新版本时由用户决定是否安装：

- 清单地址默认是 `https://github.com/AperturePrism/AperturePrism-AI-Review/releases/latest/download/latest.json`，可用环境变量 `AP_UPDATE_MANIFEST_URL` 指向自己的清单（开发/测试用）。
- 清单由 CI 在推送 `app-v*` 标签时生成：`{ version, commit, channel, url, name, size, sha256 }`，和 APK 一起上传到同一个 Release；`releases/latest` 只解析**正式发布**的版本，草稿/预发布不会推给用户。
- APP 只接受 `channel: "stable"`、HTTPS 的 GitHub 下载地址和带 64 位十六进制 `sha256` 的清单；任何一项不符合都当作「没有可用更新」，不会因此卡住启动。
- 检查由内嵌本地服务代理（WebView 直连 GitHub 会被跨域拦住）；下载到数据目录 `updates/` 后先校验大小与 `sha256`，再停掉内嵌 Node、拉起系统安装界面，重新打开 APP 时本地服务会自动重启；用户取消安装后回到前台时也会自动重启本地服务（`RunEvent::Resumed` 兜底），不必彻底退出。
- 网络不可达、清单不存在、检查超时（12 秒）或用户点「跳过检查」都直接进入应用；安装失败时留在提示页，可以重试或跳过。
- 「跳过此版本」只跳过这一个版本（记录在 localStorage），之后发新版本仍会提示；重新安装/清除数据后恢复提示。
- 只覆盖安装签名一致的 APK：签名不一致时仍会提示先导出备份、卸载再装（与上一节的限制相同）。
- 清单里的 `size` 可以缺省：缺省时下载上限退回 300MB，`sha256` 始终严格校验（与「应用更新」页的下载语义略有差异，但不影响安全性）。
- 发版要求（否则启动自更新不会生效）：
  - 打 `app-v*` 标签前必须把 `apps/web/package.json`、`apps/web/src-tauri/tauri.conf.json`、`apps/web/src-tauri/Cargo.toml` 的版本一起 bump；CI 会校验 tag 与这三处一致，不一致直接失败（否则用户装完新包还会被提示升级到自己）。
  - Release 必须发布为**非 prerelease**（草稿或勾了 pre-release 的版本不会成为 `releases/latest`，清单取不到就按「没有更新」静默跳过）。若坚持用预发布 tag，需要把清单地址换成固定入口（例如默认分支上的 `latest.json`）。
  - 仓库必须是 public：私有仓库下 `releases/latest/download/...` 与 APK 地址都需要 GitHub 凭证，本地服务目前没有 token 通道，会静默拿不到清单。

### 回退到旧版本（Android）

Android 不允许降级安装旧安装包，所以回退只切换应用内部的服务部分，界面和已有数据不动：

- 每次启动，应用会把当前随安装包发布的服务部分存档到数据目录的 `bundles/<版本>/`，同目录的 `bundle-manifest.json` 记录版本、数据库迁移列表、最低应用版本和校验值。
- 「应用更新」下面的「回退到旧版本」只列出能保留数据的版本：旧版本认识的数据库迁移必须包含现有数据库已应用的全部迁移，并且校验值一致、没有任务正在执行。点击确认后应用重启本地服务并刷新页面。
- 旧版本不认识现有数据时只显示说明，不提供回退按钮。这时只能在「本地备份」里恢复一份旧备份，备份之后新增的数据会丢失，恢复始终需要手动确认。
- 回退后的服务启动失败时，会自动退回随安装包发布的服务部分，`backend.log` 保留用于排查。安装新版 APK 后会自动回到新安装包自带的服务部分。
- 存档只保存在应用私有目录，校验值用来发现文件损坏，不是防篡改签名。
- 只有带这个功能的版本才会存档。从还没有存档功能的旧版本升级上来后，旧版本自己的服务部分没有被保存，回退列表里不会出现它；想回到那个版本，只能在「本地备份」恢复备份，或重新安装对应的安装包。

## 安全边界

- HTTP 服务只绑定 `127.0.0.1`，并对 `Host` 做回环校验，阻止 DNS rebinding；
- `AP_AUTH_TOKEN` 由 Tauri 启动时生成并通过 `invoke` 下发给 WebView，不落盘；
- Android 仅对回环地址放行明文（`network-security-config`），不使用全局 `usesCleartextTraffic`；
- 数据目录/数据库文件在 POSIX 下收紧为 `0700` / `0600`；`credential.key` 同样 `0600`；
- GitHub PAT 与模型密钥使用 AES-GCM 加密后入库，接口与日志均不回显。
- 本地 API 不回显 PAT、模型密钥或 `CREDENTIAL_MASTER_KEY`。
- 本地服务只监听本机回环地址，仅供同一台机器上的本地客户端或脚本使用，不要对外转发或暴露到公网。通过 GitHub 登录的其他用户（包括只读）可以查看本机的全部任务、结果、日志与仓库记忆，这些内容由所有者的 PAT 拉取，请只给信任的人授权。

## 与服务器模式共存

- `AP_RUNTIME=server` 仍是默认值，PostgreSQL/Redis 依赖与现有部署方式不变；
- 两套数据独立：服务器模式使用 PG，本地模式使用 SQLite，互不同步；
- 本地服务只绑定回环地址，局域网其他设备无法访问。
