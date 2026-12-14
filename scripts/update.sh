#!/bin/sh
# AperturePrism in-container online update / rollback.
# Runs inside the api container (which has docker CLI + compose + docker.sock).
#
# 更新：backup -> pull -> migrate -> up --force-recreate -> health poll.
#   备份失败立即退出（不带备份不更新）；健康检查失败默认走「兼容回滚（保留数据）」，
#   schema 不兼容时拒绝静默恢复数据库，只显著报错并保留现场/备份路径。
# 回滚：--rollback --mode compatible|restore --target <tag> [--backup-file <sql>]
#   compatible 只切旧镜像（数据库与新数据保留）；restore 先停写、psql 恢复备份再切镜像。
#
# Outputs one JSON line per step: {"level":"info|warn|error","message":"..."}
# 以及 {"level":"meta","meta":{...}} 供 API 写入更新历史（备份文件、schema 前后）。
set -u

TARGET="latest"
PROJECT="apertureprism-ai-review"
API_URL="http://127.0.0.1:30001"
TOKEN=""
BACKUP=0
DRY_RUN=0
ROLLBACK=0
MODE="compatible"
BACKUP_FILE=""
BASE_DIR="/app/docker"
COMPOSE_FILE="$BASE_DIR/docker-compose.prod.yml"
ENV_FILE="$BASE_DIR/.env.production"

BACKUP_DIR="${BACKUP_DIR:-/app/backups}"
# 备份路径限制：只接受备份目录下的 .sql，避免管理员接口把任意可读路径交给 psql。
BACKUP_ROOT="${BACKUP_DIR%/}"
BACKUP_PATH_PREFIX="$BACKUP_ROOT/"
BACKUP_SCRIPT="${BACKUP_SCRIPT_PATH:-/app/scripts/backup.mjs}"
SCHEMA_MANIFEST="${SCHEMA_MANIFEST_PATH:-/app/schema-manifest.json}"
PLAN_LIB="${ROLLBACK_PLAN_LIB:-/app/scripts/lib/rollback-plan.mjs}"
HISTORY_FILE="$BACKUP_DIR/update-history.json"
STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BACKUP_AT=""
SCHEMA_BEFORE=""
SCHEMA_AFTER=""
POSTGRES_USER_NAME="${POSTGRES_USER:-apertureprism}"
POSTGRES_DB_NAME="${POSTGRES_DB:-apertureprism}"

log() { echo "{\"level\":\"$1\",\"message\":\"$2\"}"; }
stage() { echo "{\"level\":\"stage\",\"stage\":\"$1\",\"message\":\"$2\"}"; }
meta() { echo "{\"level\":\"meta\",\"meta\":$1}"; }
json_str() {
  if [ -n "${1:-}" ]; then printf '"%s"' "$1"; else printf 'null'; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --project) PROJECT="$2"; shift 2 ;;
    --api) API_URL="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --backup) BACKUP=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    --rollback) ROLLBACK=1; shift ;;
    --mode) MODE="$2"; shift 2 ;;
    --backup-file) BACKUP_FILE="$2"; shift 2 ;;
    *) shift ;;
  esac
done

# 允许正式版和 SemVer 预发布标签（如 v1.3.0-beta.2），仍保持严格白名单：
# 只接受 vX.Y.Z[-prerelease] / latest / stable，拒绝空格、分号、下划线、
# 换行与 +build 等字符，防止目标值被拼接进后续 shell/compose 命令。
case "$TARGET" in
  ''|*[!a-zA-Z0-9.-]*) log error "invalid update target"; exit 1 ;;
esac
if ! printf '%s\n' "$TARGET" | grep -Eq '^(v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?|latest|stable)$'; then
  log error "invalid update target"
  exit 1
fi
case "$MODE" in
  compatible|restore) ;;
  *) log error "invalid rollback mode"; exit 1 ;;
esac

OLD_TAG="${IMAGE_TAG:-latest}"
NEW_MANIFEST="null"

# 返回迁移清单的一部分：json（整个清单）/migrations（数组）/version（schemaVersion）。
# 清单缺失时输出 null / 空串——「未知」不能当成「空集合」。
manifest_part() {
  [ -n "${1:-}" ] && [ -f "$1" ] || { case "${2:-}" in version) printf '' ;; *) printf 'null' ;; esac; return 0; }
  node -e '
    const fs = require("node:fs");
    const [file, part] = [process.argv[1], process.argv[2]];
    try {
      const m = JSON.parse(fs.readFileSync(file, "utf8"));
      if (part === "version") process.stdout.write(typeof m.schemaVersion === "string" ? m.schemaVersion : "");
      else if (part === "migrations") process.stdout.write(Array.isArray(m.migrations) ? JSON.stringify(m.migrations) : "null");
      else process.stdout.write(JSON.stringify(m));
    } catch {
      process.stdout.write(part === "version" ? "" : "null");
    }
  ' "$1" "$2"
}

manifest_from_stdin() {
  node -e '
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => { s += c; });
    process.stdin.on("end", () => {
      try {
        const m = JSON.parse(s);
        process.stdout.write(Array.isArray(m.migrations) ? JSON.stringify(m) : "null");
      } catch { process.stdout.write("null"); }
    });
  '
}

# 从镜像里读构建时写入的 schema 清单（旧版本不一定在运行，只能读镜像）。
# 从镜像里读构建时写入的 schema 清单（旧版本不一定在运行，只能读镜像）。
# 注意：本函数的结果会被 `$(...)` 捕获，绝不能往 stdout 打日志。
image_manifest_json() {
  if [ -n "${TARGET_MANIFEST_FILE:-}" ]; then
    manifest_part "$TARGET_MANIFEST_FILE" json
    return 0
  fi
  [ -n "${1:-}" ] || { printf 'null'; return 0; }
  docker run --rm --entrypoint cat "$1" /app/schema-manifest.json 2>/dev/null | manifest_from_stdin
}

plan_field() {
  node -e '
    try {
      const p = JSON.parse(process.argv[1]);
      const v = p[process.argv[2]];
      process.stdout.write(v === undefined || v === null ? "" : String(v));
    } catch { process.stdout.write(""); }
  ' "$1" "$2"
}

# 取 JSON 里的数组字段（迁移集合），保持 JSON 形式；缺失时输出 null。
json_array_field() {
  node -e '
    try {
      const v = JSON.parse(process.argv[1])[process.argv[2]];
      process.stdout.write(Array.isArray(v) ? JSON.stringify(v) : "null");
    } catch { process.stdout.write("null"); }
  ' "$1" "$2"
}

api_image_for() {
  printf '%s:%s' "${API_IMAGE_REPOSITORY:-ghcr.io/apertureprism/apertureprism-ai-review/api}" "$1"
}

# 当前数据库「已应用」的迁移集合：默认就是本镜像声明的集合（migrate 成功后成立）。
# $1 可选：更新流程中刚 migrate 的新镜像清单（此时运行中的 api 还是旧镜像）。
applied_migrations_json() {
  if [ -n "${APPLIED_MANIFEST_FILE:-}" ]; then
    json_array_field "$(manifest_part "$APPLIED_MANIFEST_FILE" json)" migrations
    return 0
  fi
  if [ -n "${1:-}" ] && [ "$1" != "null" ]; then
    json_array_field "$1" migrations
    return 0
  fi
  manifest_part "$SCHEMA_MANIFEST" migrations
}

plan_report() {
  node -e '
    try {
      const p = JSON.parse(process.argv[1]);
      const lines = ["回滚计划 mode=" + p.mode + " allowed=" + p.allowed + " reason=" + p.reason];
      for (const w of p.warnings || []) lines.push("- " + w);
      for (const s of p.steps || []) lines.push("  * " + s.action + ": " + s.description);
      process.stdout.write(lines.join("\n"));
    } catch { process.stdout.write("回滚计划不可用"); }
  ' "$1"
}

# 唯一判断入口：scripts/lib/rollback-plan.mjs（与 API 的 TS 镜像规则一致）。
build_plan() {
  # $1 mode, $2 current migrations json, $3 target manifest json, $4 backup file
  if [ ! -f "$PLAN_LIB" ]; then
    printf '{"mode":"%s","allowed":false,"reason":"planner_missing","steps":[],"warnings":["缺少回滚决策模块 %s"],"dataLoss":false}\n' "$1" "$PLAN_LIB"
    return 0
  fi
  printf '{"mode":"%s","targetTag":"%s","currentMigrations":%s,"targetMigrations":%s,"backupFile":%s}\n' \
    "$1" "$TARGET" "$2" "$3" "$(json_str "${4:-}")" | node "$PLAN_LIB" 2>/dev/null ||
    printf '{"mode":"%s","allowed":false,"reason":"planner_failed","steps":[],"warnings":["回滚决策模块执行失败"],"dataLoss":false}\n' "$1"
}

# 更新历史（脚本侧，文件持久化在备份卷里；API 侧另有 DB 历史）。
record_history() {
  # $1 status, $2 reason
  mkdir -p "$BACKUP_DIR" 2>/dev/null || return 0
  entry="$(printf '{"kind":"%s","fromTag":"%s","toTag":"%s","backupFile":%s,"backupAt":%s,"startedAt":"%s","finishedAt":"%s","status":"%s","reason":%s,"schemaBefore":%s,"schemaAfter":%s}' \
    "${3:-update}" "$OLD_TAG" "$TARGET" "$(json_str "$BACKUP_FILE")" "$(json_str "$BACKUP_AT")" \
    "$STARTED_AT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" "$(json_str "${2:-}")" \
    "$(json_str "$SCHEMA_BEFORE")" "$(json_str "$SCHEMA_AFTER")")"
  node -e '
    const fs = require("node:fs");
    const [file, raw] = [process.argv[1], process.argv[2]];
    let items = [];
    try { items = JSON.parse(fs.readFileSync(file, "utf8")); } catch { items = []; }
    if (!Array.isArray(items)) items = [];
    items.unshift(JSON.parse(raw));
    fs.writeFileSync(file, JSON.stringify(items.slice(0, 50), null, 2) + "\n");
  ' "$HISTORY_FILE" "$entry" 2>/dev/null || log warn "cannot write update history file"
}

log info "update target=$TARGET current=$OLD_TAG project=$PROJECT"
if [ "$DRY_RUN" = "1" ]; then
  log info "dry-run: would pull $TARGET, run migrate, then up -d --force-recreate"
  exit 0
fi

# Compose gives exported variables priority over --env-file, including the old
# IMAGE_TAG inherited from this container's service-level env_file.
export IMAGE_TAG="$TARGET"

# Rebuild the compose env file from the container environment so the script
# (and any nested `env_file:` in compose) has every production variable.
# 注意：前缀类变量（POSTGRES_/GITHUB_/EMBEDDING_/QQ_）不能带尾随 `=`，
# 否则 `GITHUB_APP_ID=` 这类变量永远匹配不上，重建出的容器会丢失凭据。
# AP_VERIFY 必须保留：丢了它，下次在线更新就不叠加 compose.verify.yml，
# 服务会建到默认网络，web 解析不到 api 导致 502（NAS 实测网络分裂事故）。
# OAUTH_REDIRECT_URI 同样必须保留，否则 OAuth 登录回调会失效。
umask 077
env | grep -E '^(DATABASE_URL|REDIS_URL|WEBUI_API_TOKEN|MODEL_PROVIDER_BASE_URLS|DEFAULT_LLM_MODEL|CREDENTIAL_MASTER_KEY|INDEX_INTERVAL_MS|API_PORT|WEB_PORT|HOST|PORT|LOG_LEVEL|NODE_ENV|AP_VERIFY|OAUTH_REDIRECT_URI|BACKUP_DIR)=|^(POSTGRES_|GITHUB_|EMBEDDING_|QQ_)' > "$ENV_FILE" || true
echo "IMAGE_TAG=$TARGET" >> "$ENV_FILE"

# Compose runs from the api container's cwd (/app), so reference the compose
# files by absolute path under BASE_DIR to avoid "no such file or directory".
COMPOSE_FILES="-f $BASE_DIR/docker-compose.prod.yml"
if [ "${AP_VERIFY:-0}" = "1" ] && [ -f "$BASE_DIR/compose.verify.yml" ]; then
  COMPOSE_FILES="-f $BASE_DIR/docker-compose.prod.yml -f $BASE_DIR/compose.verify.yml"
fi

# Preflight: fail loudly with an actionable hint instead of a cryptic
# "open ...: no such file or directory" from docker compose. Images before
# v1.0.7 baked the update.sh with relative paths and cannot self-update; they
# must be upgraded once manually (see README「升级」).
if [ ! -f "$BASE_DIR/docker-compose.prod.yml" ]; then
  log error "缺少 compose 文件 $BASE_DIR/docker-compose.prod.yml"
  log error "当前镜像版本过旧（< v1.0.7）无法在线自更新，请手动升级一次："
  log error "  编辑部署目录 docker/.env.production 中 IMAGE_TAG=vX.Y.Z 后执行："
  log error "  docker compose -f docker/docker-compose.prod.yml --env-file docker/.env.production pull"
  log error "  docker compose -f docker/docker-compose.prod.yml --env-file docker/.env.production up -d"
  exit 1
fi
compose() { docker compose --project-name "$PROJECT" $COMPOSE_FILES --env-file "$ENV_FILE" "$@"; }

# 只更新应用自身镜像（ghcr.io）：postgres/redis 来自 docker.io，NAS 上
# registry-1.docker.io 常 TLS 超时，且它们版本固定无需每次拉取。
APP_SERVICES="web api analysis-worker index-worker scheduler scan-worker migrate"
PROFILE_ARG=""
if docker ps --format '{{.Names}}' | grep -q '^apertureprism-ai-review-qq-bot-1$'; then
  PROFILE_ARG="--profile qq"
  APP_SERVICES="$APP_SERVICES qq-bot"
fi

# 需要重建的非 api 服务（api 由 detached helper 最后重启，避免杀掉本脚本）。
SERVICES=""
for svc in $APP_SERVICES; do
  case "$svc" in
    api|migrate) ;;
    *) SERVICES="$SERVICES $svc" ;;
  esac
done

TARGET_API_IMAGE=""
resolve_target_api_image() {
  if ! API_CONFIG="$(compose config --format json)"; then
    log error "cannot resolve target compose configuration"
    return 1
  fi
  TARGET_API_IMAGE="$(printf '%s' "$API_CONFIG" | node -e 'let input=""; process.stdin.setEncoding("utf8"); process.stdin.on("data", chunk => input += chunk); process.stdin.on("end", () => { try { const image = JSON.parse(input).services?.api?.image; if (typeof image !== "string" || !image) process.exit(1); process.stdout.write(image); } catch { process.exit(1); } });')" || {
    log error "cannot resolve target API image"
    return 1
  }
  [ -n "$TARGET_API_IMAGE" ] || { log error "cannot resolve target API image"; return 1; }
}

# Launch compose operations in a detached helper so stopping/recreating api cannot
# terminate the updater process that is streaming progress to the current API.
schedule_restore() {
  backup_path="$1"
  case "$backup_path" in
    *..*) log error "备份文件路径不允许包含 .."; return 1 ;;
    "$BACKUP_PATH_PREFIX"*.sql) ;;
    *) log error "备份文件必须位于 $BACKUP_DIR 下"; return 1 ;;
  esac
  if ! resolve_target_api_image; then return 1; fi
  if ! API_IMAGE="$(docker image inspect --format '{{.Id}}' "$TARGET_API_IMAGE" 2>/dev/null)" || [ -z "$API_IMAGE" ]; then
    log error "updater 镜像不可用"
    return 1
  fi
  # 恢复后要回到旧版本：先固定回旧 tag 并保存旧 env，再固定为目标 tag。
  # helper 失败时用旧 env 重启当前 api，避免把“恢复失败但目标版本已启动”
  # 误判为成功（脚本开头已经把 IMAGE_TAG 改成了 TARGET，不能直接存当前文件）。
  pin_tag "$OLD_TAG"
  original_env="$(base64 < "$ENV_FILE" | tr -d '\n')"
  pin_tag "$TARGET"
  encoded_env="$(base64 < "$ENV_FILE" | tr -d '\n')"
  # 独立 updater 的输出写入备份目录，避免 api 停服后日志随容器一起消失。
  restore_log="$BACKUP_ROOT/restore-$(date +%Y%m%dT%H%M%S).log"
  # helper 直接使用目标镜像内的 /app/docker（可写），不要再把宿主/当前镜像的
  # BASE_DIR 只读挂载进去；否则写 .env.production 会失败。
  # 备份在 ap-backups 命名卷里，用 --volumes-from 当前 api 复用同一组卷，
  # 不能把 /app/backups 当成宿主机路径挂载。
  helper_script="umask 077; ( \
if printf '%s' \"\$APRISM_UPDATE_ENV_B64\" | base64 -d > /app/docker/.env.production \
  && unset APRISM_UPDATE_ENV_B64 \
  && sleep 2 \
  && docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production stop api $SERVICES \
  && docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production exec -T postgres psql -v ON_ERROR_STOP=1 -U '$POSTGRES_USER_NAME' -d '$POSTGRES_DB_NAME' < '$backup_path'; then \
  docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production up -d --force-recreate --no-deps $SERVICES \
  && sleep 2 \
  && docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production up -d --force-recreate --no-deps api; \
else \
  echo 'rollback restore failed; restarting original stack'; \
  printf '%s' \"\$APRISM_ORIGINAL_ENV_B64\" | base64 -d > /app/docker/.env.production; \
  docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production up -d --force-recreate --no-deps $SERVICES; \
  docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production up -d --force-recreate --no-deps api; \
  exit 1; \
fi ) >> '$restore_log' 2>&1"
  if ! docker run -d --rm --name "aprism-rollback-restore-$(date +%s)" \
    --env "APRISM_UPDATE_ENV_B64=$encoded_env" \
    --env "APRISM_ORIGINAL_ENV_B64=$original_env" \
    -v /var/run/docker.sock:/var/run/docker.sock:ro \
    --volumes-from "$(hostname)" \
    -v "${GITHUB_APP_KEY_MOUNT:-/opt/apertureprism/github-app.pem}:/opt/apertureprism/github-app.pem:ro" \
    --entrypoint /bin/sh "$API_IMAGE" -c "$helper_script" >/dev/null 2>&1; then
    printf '%s' "$original_env" | base64 -d > "$ENV_FILE"
    log error "数据库恢复任务启动失败；已恢复原 IMAGE_TAG"
    return 1
  fi
}

# Recreate the api container from outside via a detached one-shot helper: doing
# it from inside api kills this updater mid-`compose up`, leaving a half-updated
# stack. The helper reuses the api image (docker CLI + compose files + sock).
schedule_api_restart() {
  if ! resolve_target_api_image; then return 1; fi
  if ! API_IMAGE="$(docker image inspect --format '{{.Id}}' "$TARGET_API_IMAGE" 2>/dev/null)" || [ -z "$API_IMAGE" ]; then
    log error "target API image is unavailable"
    return 1
  fi
  # Use the pulled image ID so a mutable tag cannot select the old API image.
  # The detached helper needs the same host key mount when it resolves compose.
  export APRISM_UPDATE_ENV_B64="$(base64 < "$ENV_FILE" | tr -d '\n')"
  if docker run -d --rm --name "aprism-api-recreate-$(date +%s)" \
    --env APRISM_UPDATE_ENV_B64 \
    -v /var/run/docker.sock:/var/run/docker.sock:ro \
    -v "${GITHUB_APP_KEY_MOUNT:-/opt/apertureprism/github-app.pem}:/opt/apertureprism/github-app.pem:ro" \
    "$API_IMAGE" \
    /bin/sh -c "umask 077; printf '%s' \"\$APRISM_UPDATE_ENV_B64\" | base64 -d > /app/docker/.env.production && unset APRISM_UPDATE_ENV_B64 && export IMAGE_TAG='$TARGET' && sleep 10 && docker compose --project-name '$PROJECT' $COMPOSE_FILES --env-file /app/docker/.env.production up -d --force-recreate --no-deps api && sleep 5 && docker image prune -f" \
    >/dev/null 2>&1; then
    log info "api restart scheduled; waiting for target runtime confirmation"
    return 0
  fi
  log error "api restart scheduling failed; restart api manually: docker compose -f docker/docker-compose.prod.yml --env-file docker/.env.production up -d --force-recreate api"
  return 1
}

wait_healthy() {
  attempt=0
  while [ "$attempt" -lt 12 ]; do
    attempt=$((attempt + 1))
    code=$(curl --connect-timeout 3 --max-time 5 -s -o /dev/null -w '%{http_code}' "$API_URL/health/ready" 2>/dev/null)
    if [ "$code" = "200" ]; then
      log info "health ok (attempt $attempt)"
      return 0
    fi
    log info "health pending ($code, attempt $attempt/12)"
    sleep 5
  done
  return 1
}

# 回滚后的冒烟：就绪之外再做一次会回滚的关键写入，确认旧版本读写得了当前库。
smoke_test() {
  attempt=0
  while [ "$attempt" -lt 6 ]; do
    attempt=$((attempt + 1))
    # 冒烟接口会做一次写入（随即回滚），需要带 API 令牌；没有令牌就无法调用。
    if [ -n "$TOKEN" ]; then
      code=$(curl --connect-timeout 3 --max-time 8 -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$API_URL/health/smoke" 2>/dev/null)
    else
      code=401
    fi
    [ "$code" = "200" ] && { log info "smoke ok (attempt $attempt)"; return 0; }
    # 更早的镜像没有冒烟接口（404），或没有令牌可用（401）：这次没有真正验证，
    # 返回 2 让调用方写进更新历史，由 wait_healthy 的就绪检查兜底。
    case "$code" in 404|401|403) log warn "冒烟检查已跳过（${code}）：本次回滚只做了就绪检查"; return 2 ;; esac
    log info "smoke pending ($code, attempt $attempt/6)"
    sleep 4
  done
  return 1
}

pin_tag() {
  export IMAGE_TAG="$1"
  # 不用 sed -i：BSD sed 的 -i 需要额外空参数，GNU sed 不需要。
  sed "s/^IMAGE_TAG=.*/IMAGE_TAG=$1/" "$ENV_FILE" > "$ENV_FILE.tmp" && mv "$ENV_FILE.tmp" "$ENV_FILE"
}

restore_database() {
  [ -n "$BACKUP_FILE" ] || { log error "缺少备份文件，拒绝恢复"; return 1; }
  case "$BACKUP_FILE" in
    *..*) log error "备份文件路径不允许包含 .."; return 1 ;;
    "$BACKUP_PATH_PREFIX"*.sql) ;;
    *) log error "备份文件必须位于 $BACKUP_DIR 下"; return 1 ;;
  esac
  [ -f "$BACKUP_FILE" ] || { log error "备份文件不存在：$BACKUP_FILE"; return 1; }
  stage restore "恢复数据库备份"
  log warn "破坏性恢复：用 $BACKUP_FILE 覆盖当前数据库，备份之后的新数据会丢失"
  # 当前 API 负责请求与 SSE；在其容器外执行恢复，避免停止自身杀掉恢复脚本。
  if ! schedule_restore "$BACKUP_FILE"; then
    log error "数据库恢复任务启动失败；数据库未改动"
    return 1
  fi
  log info "数据库恢复任务已启动（备份之后的写入将丢失）"
  return 0
}

# ---------------------------------------------------------------- 回滚模式
if [ "$ROLLBACK" = "1" ]; then
  log info "rollback target=$OLD_TAG mode=$MODE"
  stage check "检查回滚计划"
  SCHEMA_BEFORE="$(manifest_part "$SCHEMA_MANIFEST" version)"
  APPLIED_JSON="$(applied_migrations_json "")"
  OLD_MANIFEST_JSON="$(image_manifest_json "$(api_image_for "$TARGET")")"
  OLD_MIGRATIONS="$(json_array_field "$OLD_MANIFEST_JSON" migrations)"
  PLAN="$(build_plan "$MODE" "$APPLIED_JSON" "$OLD_MIGRATIONS" "$BACKUP_FILE")"
  ALLOWED="$(plan_field "$PLAN" allowed)"
  plan_report "$PLAN" | while IFS= read -r line; do log info "$line"; done
  if [ "$ALLOWED" != "true" ]; then
    log error "回滚被拒绝：$(plan_field "$PLAN" reason)"
    log error "未做任何改动（镜像与数据库均保持不变）"
    record_history "failed" "rollback_refused" rollback
    exit 1
  fi
  if [ "$MODE" = "restore" ]; then
    if ! restore_database; then
      record_history "failed" "restore_failed" rollback
      exit 1
    fi
    meta "{\"backupFile\":$(json_str \"$BACKUP_FILE\"),\"backupAt\":$(json_str \"$BACKUP_AT\"),\"schemaBefore\":$(json_str \"$SCHEMA_BEFORE\"),\"startedAt\":\"$STARTED_AT\"}"
    record_history "pending" "" rollback
    stage done "数据库恢复与旧版本重启任务已启动"
    exit 0
  else
    log info "兼容回滚：数据库保留，新数据不丢"
  fi

  stage pull "拉取旧版本镜像"
  if ! compose $PROFILE_ARG pull $APP_SERVICES 2>&1; then
    log error "pull failed"
    record_history "failed" "pull_failed" rollback
    exit 1
  fi
  pin_tag "$TARGET"
  stage up "重建并启动非 API 服务"
  if ! compose $PROFILE_ARG up -d --force-recreate --no-deps $SERVICES 2>&1; then
    log error "up failed"
    record_history "failed" "up_failed" rollback
    exit 1
  fi
  stage api "重启 API 容器"
  if ! schedule_api_restart; then
    record_history "failed" "rollback_api_restart_failed" rollback
    exit 1
  fi
  stage health "等待 API 重启后健康检查"
  if ! wait_healthy; then
    log error "回滚后健康检查失败：请人工检查"
    record_history "failed" "rollback_health_failed" rollback
    exit 1
  fi
  SMOKE_NOTE=""
  if [ "$MODE" = "compatible" ]; then
    smoke_test && smoke_rc=0 || smoke_rc=$?
    if [ "$smoke_rc" -eq 1 ]; then
      log error "回滚后冒烟检查失败：旧版本无法正常读写当前数据库，请人工检查或改用恢复备份"
      record_history "failed" "rollback_smoke_failed" rollback
      exit 1
    fi
    [ "$smoke_rc" -eq 2 ] && SMOKE_NOTE="rollback_smoke_skipped"
  fi
  meta "{\"backupFile\":$(json_str "$BACKUP_FILE"),\"backupAt\":$(json_str "$BACKUP_AT"),\"schemaBefore\":$(json_str "$SCHEMA_BEFORE"),\"startedAt\":\"$STARTED_AT\"}"
  record_history "pending" "$SMOKE_NOTE" rollback
  stage done "回滚镜像已部署，等待 API 版本确认"
  exit 0
fi

# ---------------------------------------------------------------- 更新模式
SCHEMA_BEFORE="$(manifest_part "$SCHEMA_MANIFEST" version)"

stage backup "备份配置与数据库"
if [ "$BACKUP" = "1" ]; then
  if [ ! -f "$BACKUP_SCRIPT" ]; then
    log error "缺少备份脚本 ${BACKUP_SCRIPT}：无法在更新前备份，已中止更新"
    record_history "failed" "backup_script_missing"
    exit 1
  fi
  log info "backing up database…"
  BACKUP_OUTPUT="$(node "$BACKUP_SCRIPT" 2>&1)" || {
    log error "备份失败，已中止更新（当前镜像与数据库保持不变）"
    printf '%s\n' "$BACKUP_OUTPUT" | tail -n 3 | while IFS= read -r line; do log error "$line"; done
    record_history "failed" "backup_failed"
    exit 1
  }
  BACKUP_JSON="$(printf '%s\n' "$BACKUP_OUTPUT" | tail -n 1)"
  BACKUP_FILE="$(plan_field "$BACKUP_JSON" backupFile)"
  BACKUP_AT="$(plan_field "$BACKUP_JSON" backupAt)"
  if [ -z "$BACKUP_FILE" ] || [ ! -f "$BACKUP_FILE" ]; then
    log error "备份脚本未产出可用备份，已中止更新"
    record_history "failed" "backup_invalid"
    exit 1
  fi
  log info "backup ok: $BACKUP_FILE"
  meta "{\"backupFile\":$(json_str "$BACKUP_FILE"),\"backupAt\":$(json_str "$BACKUP_AT"),\"schemaBefore\":$(json_str "$SCHEMA_BEFORE"),\"startedAt\":\"$STARTED_AT\"}"
fi

stage pull "拉取镜像"
# 每轮更新拉新 latest 后旧镜像会失去引用但不会自动删除，累积多轮后可能占满磁盘
# （实测有环境累积 76 个镜像、24GB 可回收，导致 containerd 写入 ingest 失败）。
# 拉取前先按可用空间决定是否提前回收，避免拉到一半因 no space 失败。
AVAIL_MB=$(df -Pm /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}')
if [ -n "$AVAIL_MB" ]; then
  log info "disk available: ${AVAIL_MB}MB"
  if [ "$AVAIL_MB" -lt 8192 ]; then
    log warn "low disk space, reclaiming dangling images before pull"
    # 只删无标签的悬空镜像，不动当前在用或已打标签的镜像。
    docker image prune -f >/dev/null 2>&1 || true
    AVAIL_MB=$(df -Pm /var/lib/docker 2>/dev/null | awk 'NR==2 {print $4}')
    log info "disk available after prune: ${AVAIL_MB}MB"
  fi
fi

log info "pulling ${TARGET}…"
if ! compose $PROFILE_ARG pull $APP_SERVICES 2>&1; then
  log error "pull failed"
  exit 1
fi
log info "pull ok"

# 新镜像声明的迁移集合 = migrate 成功后数据库里「已应用」的集合。
if resolve_target_api_image; then
  NEW_MANIFEST="$(image_manifest_json "$TARGET_API_IMAGE")"
  SCHEMA_AFTER="$(plan_field "$NEW_MANIFEST" schemaVersion)"
fi

stage migrate "执行数据库迁移"
log info "applying migrations…"
# -T 强制非交互：api 容器内由 Node spawn 执行时 stdin 非 TTY，缺 -T 时
# compose run 可能在创建 migrate 容器后挂起（无法分配 TTY）。
if ! compose run --rm -T migrate 2>&1; then
  log error "migrate failed"
  record_history "failed" "migrate_failed"
  exit 1
fi
log info "migrate ok"

stage up "重建并启动容器"
log info "recreating service containers…"
# Recreate every service EXCEPT api: recreating the api container from inside
# the api container would kill this updater mid-run (see the api stage below).
# --no-deps 防止 web 的 depends_on 把 api 也带进来重建（会杀掉本脚本）。
# migrate 是已执行的一次性服务，不进 up 列表。
if ! compose $PROFILE_ARG up -d --force-recreate --no-deps $SERVICES 2>&1; then
  log error "up failed"
  record_history "failed" "up_failed"
  exit 1
fi
log info "up ok"

stage health "等待服务健康检查"
# 此时 api 容器尚未重启，/health/ready 探测的是旧进程，只能用于回滚非 api
# 服务；它不能作为目标版本已运行的证据。版本确认只依赖新 api 镜像内的
# package.json（见 apps/api/src/update.ts 的 packageVersion）。
if ! wait_healthy; then
  log error "health check failed; evaluating automatic rollback to $OLD_TAG"
  APPLIED_MIGRATIONS="$(applied_migrations_json "$NEW_MANIFEST")"
  OLD_MANIFEST_JSON="$(image_manifest_json "$(api_image_for "$OLD_TAG")")"
  OLD_MIGRATIONS="$(json_array_field "$OLD_MANIFEST_JSON" migrations)"
  PLAN="$(build_plan compatible "$APPLIED_MIGRATIONS" "$OLD_MIGRATIONS" "$BACKUP_FILE")"
  plan_report "$PLAN" | while IFS= read -r line; do log info "$line"; done
  if [ "$(plan_field "$PLAN" allowed)" = "true" ]; then
    log info "schema 兼容：只切回旧镜像 ${OLD_TAG}，数据库保留，新数据不丢"
    pin_tag "$OLD_TAG"
    if compose $PROFILE_ARG up -d --force-recreate --no-deps $SERVICES 2>&1; then
      log info "rolled back to $OLD_TAG (image only, database kept)"
      record_history "failed" "health_check_failed_rolled_back"
    else
      log error "rollback failed; manual intervention required"
      record_history "failed" "rollback_failed"
    fi
    exit 1
  fi
  # 不兼容/无法判定：绝不静默恢复数据库，保留现场与备份路径供人工决策。
  log error "自动回滚被拒绝：$(plan_field "$PLAN" reason)"
  log error "数据库未做任何恢复；更新期间的写入仍保留"
  log error "备份文件：${BACKUP_FILE:-<本次未备份>}"
  log error "人工确认后使用破坏性回滚（恢复备份，会丢备份后的新数据）：POST /update/rollback {\"mode\":\"restore\",\"confirm\":\"ROLLBACK\"}"
  record_history "failed" "auto_rollback_refused"
  exit 1
fi

# 容器重建后，nginx 解析到新 api 容器 IP 有一小段传播窗口；先经 nginx 层
# 做一次端到端探测并停留几秒，确保各服务已就绪，再安排 api 自身的重启。
log info "waiting for web layer (nginx -> api)…"
web_attempt=0
while [ "$web_attempt" -lt 8 ]; do
  web_attempt=$((web_attempt + 1))
  code=$(curl --connect-timeout 3 --max-time 5 -s -o /dev/null -w '%{http_code}' "http://web/health/live" 2>/dev/null)
  if [ "$code" = "200" ]; then
    log info "web layer ok (attempt $web_attempt)"
    break
  fi
  log info "web layer pending ($code, attempt $web_attempt/8)"
  sleep 2
done
sleep 2

stage api "重启 API 容器"
log info "scheduling api restart…"
if ! schedule_api_restart; then
  record_history "failed" "api_restart_failed"
  exit 1
fi

stage done "镜像已部署，等待 API 版本确认"
meta "{\"backupFile\":$(json_str "$BACKUP_FILE"),\"backupAt\":$(json_str "$BACKUP_AT"),\"schemaBefore\":$(json_str "$SCHEMA_BEFORE"),\"schemaAfter\":$(json_str "$SCHEMA_AFTER"),\"startedAt\":\"$STARTED_AT\"}"
record_history "pending"
log info "API 正在重启；运行版本确认前不会标记更新成功"
exit 0
