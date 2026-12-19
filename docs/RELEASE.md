# 发布与发行版 Tag 规范

本项目有**两套互相独立的发行版**，用两套 tag 前缀区分，互不混用：

| 发行版 | tag 形式 | Release 标题（name） | 产物 | 工作流 |
| --- | --- | --- | --- | --- |
| **Docker / 网页部署版** | `v1.3.0`（正式）<br>`v1.3.1-beta.1`（预发布） | `v1.3.0 · Docker 部署版`<br>**不得包含 `app` 字样** | GHCR 8 个镜像（api / web / 各 worker …）+ GitHub Release | `docker-publish.yml`（push `v*` tag 触发） |
| **APP 安装包版**（桌面 + Android） | `app-v1.3.0`（正式）<br>`app-v1.3.0-beta.13`（beta） | `App v1.3.0-beta.13`<br>**必须包含 `app` 字样** | macOS dmg / tar.gz、Windows exe / msi、Android 4 个 ABI 的 APK、`latest.json` 更新清单 | `tauri-app.yml`（push `app-v*` tag 触发） |

## 为什么要区分

更新检查靠 Release 标题区分两套渠道（`apps/api/src/update.ts` 的 `isAppRelease`、
`apps/local-server/src/app-update.ts` 的 `releaseTitle`）：

- 标题含 `app`（不区分大小写）→ **APP 更新**（选带 arm64 APK 的发行版，读 `latest.json` / Release assets）。
- 标题不含 `app` → **网页 / Docker 在线更新**（对比 GHCR 镜像 tag 与网页发行版）。

所以：Docker 版的 Release 标题**不能**出现 `app`，APP 版的标题**必须**保留 `app`（`app-v*` tag 本身已满足）。
此外 `docker-publish.yml` 在 tag 触发时按 `git tag -l 'v*'` 找上一个版本生成变更列表，不会把 `app-v*` 算进来。

## 发布步骤

### 1. 先出 APP beta / 正式版（`app-v*`）

```bash
# 例：1.3.0-beta.12 -> 1.3.0-beta.13（会把全部 package.json、tauri.conf.json、
# Cargo.toml / Cargo.lock、tauri.windows.conf.json、本地服务版本一起改好并重建 local-server.mjs）
node scripts/release-bump.mjs --app 1.3.0-beta.13
git push origin main && git push origin app-v1.3.0-beta.13
```

- `tauri-app.yml` 三个作业（macOS / Windows / Android）完成前会跑 `scripts/check-release-version.mjs`
  校验 tag 与版本一致；不一致直接失败。
- 桌面作业用 tauri-action 建**草稿** Release，Android 作业把 4 个 APK 和 `latest.json` 上传进去。
- 等三个作业都绿后，补写发行说明并人工发布（beta 选 prerelease，正式版不选）：

```bash
gh release edit app-v1.3.0-beta.13 --draft=false --prerelease=true \
  --title "App v1.3.0-beta.13" --notes-file /tmp/release-app.md
```

> 仅 `workflow_dispatch` 手动触发时没有 tag，tauri-action 会生成 `app-v<run_number>` 草稿（产物只在 Actions 工件里），
> 这类草稿不是正式版本，定期清理即可。

### 2. 再出 Docker / 网页部署版（`v*`）

```bash
node scripts/release-bump.mjs 1.3.0
git push origin main && git push origin v1.3.0
```

- `docker-publish.yml`：Test → 构建并推送 8 个镜像（`:1.3.0` / `:v1.3.0` / `:latest`）→ 自动创建 Release
  （tag 带 `-` 为 prerelease，否则成为 Latest）→ 触发「Generate & deploy changelog」重新生成官网更新日志。
- 自动生成的 notes 较简略，发布完成后用 `gh release edit v1.3.0 --title "v1.3.0 · Docker 部署版" --notes-file …`
  补写完整说明，再手动触发一次 `gh workflow run "Generate & deploy changelog" --ref main` 让更新日志页刷新。

## 版本号约定

- 两套发行版**共用同一份应用版本号**（根 `package.json` / `apps/web/package.json` / `tauri.conf.json` / `Cargo.toml` /
  `apps/local-server/src/version.ts`），由 `scripts/release-bump.mjs` 统一维护。
- 同一版本线内：先发 `X.Y.Z-beta.N` 预发布（tag 均带 `-`，不占 Latest），稳定后再发 `X.Y.Z` 正式版。
- 已经正式发版后若要继续预发布，请升到下一个版本线（如 `1.3.1-beta.1`），不要复用已发布过的版本号。
- Windows 安装器版本号只接受数字，`tauri.windows.conf.json` 自动按 `1.3.0-beta.N → 1.3.0-N`、正式版 `1.3.0` 换算。