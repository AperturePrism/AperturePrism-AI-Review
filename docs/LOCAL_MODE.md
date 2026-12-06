# 本地单机模式（APP / 无服务器）

本地单机模式把 API 运行时、SQLite 数据库和后台任务全部放进 APP：Android 端由 Tauri 启动内嵌 Node，监听 `127.0.0.1`，WebView 与同机浏览器共用同一个 HTTP 服务。

## 架构

| 层 | 服务器模式 | 本地单机模式 |
| --- | --- | --- |
| 数据库 | PostgreSQL + pgvector | SQLite（`<dataDir>/app.db`），WAL |
| 向量检索 | pgvector 余弦相似度 | FTS5 trigram + bm25，必要时 LIKE 降级 |
| 事件 | Redis Pub/Sub + SSE | 进程内 EventEmitter + `GET /events/poll` |
| 任务租约 | Redis 租约 + 常驻 worker | SQLite `task_queue` 租约 + APP 内定时器 |
| GitHub | GitHub App / OAuth | Personal Access Token（`GITHUB_PAT`） |
| 模型 | 多 provider 路由 | OpenAI 兼容网关（`LOCAL_LLM_*`） |
| 触发方式 | Webhook 自动触发 | 手动/定时，Webhook 返回 404 |

进程链路：

```
Tauri (Rust)
  └─ 拉起 nativeLibraryDir/libnode.so
       └─ assets/local-server.mjs
            ├─ 127.0.0.1:37901..37910（端口占用时顺延）
            ├─ SQLite 迁移 + 任务队列
            ├─ analysis / scan / index 定时器
            └─ runtime.json / backend.log（写在 dataDir）
```

前端通过 Tauri 命令 `local_api_base` 取得实际端口；基地址优先级为：用户手动设置 > 本地服务端口 > `VITE_API_BASE_URL`。

## 数据目录

| 环境 | 默认位置 |
| --- | --- |
| Android APP | Tauri `app_data_dir()`（由 Rust 通过 `AP_DATA_DIR` 注入） |
| 手动运行（Windows） | `%USERPROFILE%\.apertureprism` |
| 手动运行（Linux/macOS） | `~/.apertureprism` |

目录内容：`app.db`、`runtime.json`、`backend.log`、`local-server.mjs`（Rust 从安装包写出）。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `AP_RUNTIME` | `server` | `local` 时允许不配 Redis；Webhook/OAuth 路由返回 404 |
| `AP_DATA_DIR` | `~/.apertureprism` | 本地服务数据目录 |
| `AP_PORT` / `LOCAL_SERVER_PORT` | `37901` | 仅监听 `127.0.0.1`，APP 内由 Tauri 协商注入 |
| `GITHUB_PAT` | 空 | GitHub Personal Access Token；PAT 模式不换取 installation token |
| `LOCAL_LLM_BASE_URL` | 空 | OpenAI 兼容地址，需包含 `/v1` |
| `LOCAL_LLM_API_KEY` | 空 | 本地/自建网关的密钥 |
| `LOCAL_LLM_MODEL` | 空 | 默认模型名 |
| `AP_ANALYSIS_INTERVAL_MS` | `5000` | 分析轮询间隔 |
| `AP_SCAN_INTERVAL_MS` | `60000` | 扫描间隔 |
| `AP_INDEX_INTERVAL_MS` | `300000` | 索引间隔 |

## 手动运行本地服务

```bash
npm ci
npm run build:local-server
AP_DATA_DIR=/tmp/aprism-data node apps/web/src-tauri/assets/local-server.mjs
```

启动成功会输出 `READY <port>`，并写入 `runtime.json`。可用端点：

- `GET /health/live`
- `GET /health/ready`（含 SQLite 检查）
- `GET /runtime/status`（数据库与三个 worker 状态）
- `GET /events/poll?cursor=&limit=`

## 构建 Android APK

前置：Node 22、JDK 17、Android SDK/NDK、Rust `aarch64-linux-android` 目标，以及 Node 22 arm64 产物（`node-android-arm64` artifact）。

```bash
npm ci
npm run build:local-server
node scripts/android-spike.mjs   # 安装 libnode.so，补 extractNativeLibs / usesCleartextTraffic
cd apps/web && npm run app:android:init
cd apps/web && npm run app:android:build
```

CI 的 android job 已包含以上步骤，并会下载最新的 `node-android-arm64` artifact。设备上验证：

1. 安装 APK 并启动；
2. 浏览器访问 `http://127.0.0.1:37901/health/live`；
3. 返回 `{"ok":true,...}` 即本地服务已就绪。

## 与服务器模式共存

- `AP_RUNTIME=server` 仍是默认值，PostgreSQL/Redis 依赖与现有部署方式不变。
- `AP_RUNTIME=local` 只影响 API/worker 的依赖选择，不会改写数据库结构。
- 两套数据独立：服务器模式使用 PG，本地模式使用 SQLite，互不同步。
- 本地服务只绑定回环地址，局域网其他设备无法访问。

## 已知限制

- 不包含 Webhook 自动触发、SSE 实时事件、多用户 OAuth。
- 向量检索降级为关键词召回，语义近似能力弱于 pgvector。
- 业务 API 路由与真实 analysis/scan/index handler 的本地接线仍在推进；当前本地服务已提供健康检查、运行时状态与任务事件。
