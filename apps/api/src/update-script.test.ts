import { execFile } from "node:child_process";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";

const execute = promisify(execFile);
const fixtures: string[] = [];
const source = await readFile(
  new URL("../../../scripts/update.sh", import.meta.url),
  "utf8",
);

function shellPath(path: string) {
  return path
    .replaceAll("\\", "/")
    .replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
}

/** 由 node 读写的路径（Windows 下 node 不认 MSYS 的 /c/... 形式）。 */
function nodePath(path: string) {
  return path.replaceAll("\\", "/");
}

/** 只挑 detached helper 的 docker run（读取 schema 清单的 docker run 不算）。 */
function helperRun(trace: string): string | undefined {
  return trace
    .split("\n")
    .find(
      (line) =>
        line.includes(" docker run ") && line.includes("--env APRISM_UPDATE_ENV_B64"),
    );
}

async function runScript(
  options: {
    target?: string;
    health?: string;
    helperExit?: string;
    executeHelper?: boolean;
    imageExit?: string;
    configOutput?: string;
    dryRun?: boolean;
    rollback?: boolean;
    mode?: string;
    backupFile?: string;
    appliedManifest?: unknown;
    targetManifest?: unknown;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "aperture-update-"));
  fixtures.push(dir);
  const bin = join(dir, "bin");
  const base = join(dir, "docker");
  const trace = join(dir, "trace");
  const backups = join(dir, "backups");
  await mkdir(bin);
  await mkdir(base);
  await mkdir(backups);
  await writeFile(join(base, "docker-compose.prod.yml"), "services: {}\n");
  await writeFile(join(base, "compose.verify.yml"), "services: {}\n");
  const appliedManifest = join(dir, "applied-manifest.json");
  const targetManifest = join(dir, "target-manifest.json");
  await writeFile(
    appliedManifest,
    options.appliedManifest === undefined ? "null" : JSON.stringify(options.appliedManifest),
  );
  await writeFile(
    targetManifest,
    options.targetManifest === undefined ? "null" : JSON.stringify(options.targetManifest),
  );
  const script = join(dir, "update.sh");
  await writeFile(
    script,
    source.replace('BASE_DIR="/app/docker"', `BASE_DIR="${shellPath(base)}"`),
  );
  const commands: Record<string, string> = {
    docker: `#!/bin/sh
printf 'IMAGE_TAG=%s docker %s\\n' "$IMAGE_TAG" "$*" >> "$MOCK_TRACE"
case "$1" in
  ps) exit 0 ;;
  inspect) printf 'old-api-image:v1.2.15\\n' ;;
  image)
    if [ "$2" = "inspect" ]; then
      [ "\${MOCK_IMAGE_EXIT:-0}" = "0" ] || exit "$MOCK_IMAGE_EXIT"
      case "$*" in
        *'ghcr.io/apertureprism/apertureprism-ai-review/api:'*) ;;
        *) exit 1 ;;
      esac
      printf 'sha256:target-api-image\\n'
    fi ;;
  compose)
    case " $* " in
      *' config --format json '*)
        if [ -n "\${MOCK_CONFIG_OUTPUT:-}" ]; then
          printf '%s' "$MOCK_CONFIG_OUTPUT"
        else
          printf '{"services":{"postgres":{"image":"pgvector/pgvector:pg16"},"redis":{"image":"redis:7-alpine"},"api":{"image":"ghcr.io/apertureprism/apertureprism-ai-review/api:%s"}}}\\n' "$IMAGE_TAG"
        fi ;;
      *' config --images api '*) printf 'pgvector/pgvector:pg16\\nredis:7-alpine\\nghcr.io/apertureprism/apertureprism-ai-review/api:%s\\n' "$IMAGE_TAG" ;;
    esac ;;
  run)
    [ "\${MOCK_HELPER_EXIT:-0}" = "0" ] || exit "$MOCK_HELPER_EXIT"
    if [ "\${MOCK_EXECUTE_HELPER:-0}" = "1" ]; then
      while [ "$#" -gt 0 ]; do
        if [ "$1" = "-c" ]; then
          shift
          helper=$(printf '%s' "$1" | sed "s@/app/docker/.env.production@$TEST_ENV@g")
          sh -c "$helper"
          exit $?
        fi
        shift
      done
    fi ;;

esac
exit 0
`,
    curl: `#!/bin/sh
printf '%s' "\${MOCK_HEALTH:-200}"
`,
    realpath: `#!/bin/sh
case "$1" in
  -m) shift ;;
esac
node -e 'const path=require("node:path"); process.stdout.write(path.resolve(process.argv[1]))' "$1"
`,
    sleep: "#!/bin/sh\nexit 0\n",
    df: "#!/bin/sh\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted\\nfixture 10000 1 9999 1%% /\\n'\n",
    hostname: "#!/bin/sh\nprintf 'fixture-api-container\\n'\n",
  };
  await Promise.all(
    Object.entries(commands).map(async ([name, content]) => {
      const path = join(bin, name);
      await writeFile(path, content);
      await chmod(path, 0o755);
    }),
  );
  const varargs: string[] = [];
  const backupPath = options.backupFile ?? join(backups, "backup.sql");
  await writeFile(backupPath, "-- fixture dump\n");
  // 脚本按 BACKUP_DIR 前缀做文本校验，测试传入与 BACKUP_DIR 同风格的路径。
  const backupShellPath = backupPath.replace(/\\/g, "/");
  if (options.rollback) {
    varargs.push("--rollback", "--mode", options.mode ?? "compatible");
    if ((options.mode ?? "compatible") === "restore") {
      varargs.push("--backup-file", backupShellPath);
    }
  }
  let stdout = "";
  let stderr = "";
  let code = 0;
  try {
    const result = await execute(
      "bash",
      [
        "--noprofile",
        "--norc",
        "-c",
        'export PATH="$TEST_BIN:$PATH"; exec sh "$TEST_SCRIPT" --target "$TEST_TARGET" "$@"',
        "update-test",
        ...(options.dryRun ? ["--dry-run"] : []),
        ...varargs,
      ],
      {
        env: {
          ...process.env,
          TEST_BIN: shellPath(bin),
          TEST_SCRIPT: shellPath(script),
          TEST_TARGET: options.target ?? "v1.2.17",
          TEST_ENV: shellPath(join(base, "helper.env")),
          MOCK_EXECUTE_HELPER: options.executeHelper ? "1" : "0",
          MOCK_TRACE: shellPath(trace),
          MOCK_HEALTH: options.health ?? "200",
          MOCK_HELPER_EXIT: options.helperExit ?? "0",
          MOCK_IMAGE_EXIT: options.imageExit ?? "0",
          MOCK_CONFIG_OUTPUT: options.configOutput ?? "",
          BACKUP_DIR: nodePath(backups),
          SCHEMA_MANIFEST_PATH: nodePath(join(dir, "missing-manifest.json")),
          APPLIED_MANIFEST_FILE: nodePath(appliedManifest),
          TARGET_MANIFEST_FILE: nodePath(targetManifest),
          ROLLBACK_PLAN_LIB: nodePath(
            fileURLToPath(new URL("../../../scripts/lib/rollback-plan.mjs", import.meta.url)),
          ),
          IMAGE_TAG: "v1.2.15",
          UPDATE_VERSION: "v1.2.15",
          AP_VERIFY: "1",
          GITHUB_APP_KEY_MOUNT: "/host/fixture-github.pem",
        },
        timeout: 20_000,
        maxBuffer: 256_000,
      },
    );
    stdout = result.stdout;
    stderr = result.stderr;
  } catch (error) {
    const failure = error as Error & {
      code?: number;
      stdout?: string;
      stderr?: string;
    };
    if (typeof failure.code !== "number") throw error;
    code = failure.code;
    stdout = failure.stdout ?? "";
    stderr = failure.stderr ?? "";
  }
  return {
    code,
    stdout,
    stderr,
    trace: await readFile(trace, "utf8").catch(() => ""),
    envFile: await readFile(join(base, ".env.production"), "utf8").catch(
      () => "",
    ),
    helperEnv: await readFile(join(base, "helper.env"), "utf8").catch(() => ""),
  };
}

afterEach(async () => {
  await Promise.all(
    fixtures.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe(
  "online update shell orchestration (mock Docker only)",
  { timeout: 30_000 },
  () => {
    it("exports the selected target for pull, migration and recreation despite old container env", async () => {
      const result = await runScript();
      expect(result.code).toBe(0);
      const composeCalls = result.trace
        .split("\n")
        .filter((line) => line.includes(" docker compose "));
      expect(composeCalls.length).toBeGreaterThanOrEqual(3);
      for (const call of composeCalls)
        expect(call).toMatch(/^IMAGE_TAG=v1\.2\.17 /);
      expect(result.envFile).toContain("IMAGE_TAG=v1.2.17\n");
      expect(result.trace).toContain("compose.verify.yml");
    });

    it.each(["v1.3.0-beta.2", "1.3.0-rc.10", "v2.0.0-alpha.1"])(
      "accepts SemVer prerelease targets end-to-end (%s)",
      async (target) => {
        const result = await runScript({ target, executeHelper: true });
        expect(result.code).toBe(0);
        expect(result.stdout).not.toContain("invalid update target");
        expect(result.envFile).toContain(`IMAGE_TAG=${target}\n`);
        const composeCalls = result.trace
          .split("\n")
          .filter((line) => line.includes(" docker compose "));
        expect(composeCalls.length).toBeGreaterThanOrEqual(3);
        for (const call of composeCalls)
          expect(call.startsWith(`IMAGE_TAG=${target} `)).toBe(true);
        const helper = result.trace
          .split("\n")
          .find((line) => line.includes(" docker run "));
        expect(helper).toContain("sha256:target-api-image");
        expect(helper).toContain(target);
      },
    );

    it.each([
      "v1.3.0-beta.2;false",
      "v1.3.0-beta_2",
      "v1.3.0-",
      "v1.3.0-beta..2",
      "v1.3.0-beta.2+build",
      "v1.3.0-beta.2\n",
    ])("rejects malformed prerelease targets (%j)", async (target) => {
      const result = await runScript({ target });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("invalid update target");
      expect(result.trace).toBe("");
      expect(result.envFile).toBe("");
    });

    it("runs the detached helper from the pulled target image ID, not the old API image", async () => {
      const result = await runScript();
      expect(result.code).toBe(0);
      const helper = helperRun(result.trace);
      expect(helper).toContain("sha256:target-api-image");
      expect(helper).not.toContain("old-api-image");
      expect(helper).toContain("--force-recreate --no-deps api");
      expect(helper).toContain(
        "/host/fixture-github.pem:/opt/apertureprism/github-app.pem:ro",
      );
      expect(helper).toContain("--env APRISM_UPDATE_ENV_B64");
      expect(helper).not.toContain(
        Buffer.from(result.envFile).toString("base64"),
      );
    });

    it("executes the generated helper shell with the target environment and forced API recreation", async () => {
      const result = await runScript({ executeHelper: true });
      expect(result.code).toBe(0);
      expect(result.helperEnv).toBe(result.envFile);
      const apiRecreation = result.trace
        .split("\n")
        .find(
          (line) =>
            line.includes(" docker compose ") &&
            line.endsWith(" up -d --force-recreate --no-deps api"),
        );
      expect(apiRecreation).toMatch(/^IMAGE_TAG=v1\.2\.17 docker compose /);
    });

    it("does not mark restart scheduling failure as a successful script", async () => {
      const result = await runScript({ helperExit: "1" });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("api restart scheduling failed");
      expect(result.stdout).not.toContain('"stage":"done"');
    });

    it("fails closed when the target helper image cannot be resolved", async () => {
      const result = await runScript({ imageExit: "1" });
      expect(result.code).not.toBe(0);
      expect(helperRun(result.trace)).toBeUndefined();
    });

    it.each(["not-json", '{"services":{"redis":{"image":"redis:7-alpine"}}}'])(
      "does not launch a helper from malformed or missing API config (%j)",
      async (configOutput) => {
        const result = await runScript({ configOutput });
        expect(result.code).not.toBe(0);
        expect(helperRun(result.trace)).toBeUndefined();
      },
    );

    it("refuses an unknown target schema on health failure and never touches the database", async () => {
      // 旧镜像（早于 MIN_ROLLBACK_TAG）没有 schema 清单：无法证明兼容 → 不切镜像、不恢复数据库，只显著报错。
      const result = await runScript({ health: "503" });
      expect(result.code).not.toBe(0);
      const recreations = result.trace
        .split("\n")
        .filter((line) => line.includes(" up -d "));
      expect(recreations).toHaveLength(1);
      expect(recreations[0]).toMatch(/^IMAGE_TAG=v1\.2\.17 /);
      expect(result.envFile).toContain("IMAGE_TAG=v1.2.17\n");
      expect(result.stdout).toContain("target_too_old");
      expect(result.stdout).toContain("数据库未做任何恢复");
      expect(result.trace).not.toContain("psql");
      expect(helperRun(result.trace)).toBeUndefined();
    });

    it("rolls back the image only when the applied schema is compatible", async () => {
      const result = await runScript({
        health: "503",
        appliedManifest: { schemaVersion: "new", migrations: [{ tag: "0001_a", when: 1 }] },
        targetManifest: {
          schemaVersion: "old",
          migrations: [
            { tag: "0001_a", when: 1 },
            { tag: "0002_b", when: 2 },
          ],
        },
      });
      expect(result.code).not.toBe(0);
      const recreations = result.trace
        .split("\n")
        .filter((line) => line.includes(" up -d "));
      expect(recreations).toHaveLength(2);
      expect(recreations[0]).toMatch(/^IMAGE_TAG=v1\.2\.17 /);
      expect(recreations[1]).toMatch(/^IMAGE_TAG=v1\.2\.15 /);
      expect(result.envFile).toContain("IMAGE_TAG=v1.2.15\n");
      expect(result.stdout).toContain("数据库保留，新数据不丢");
      // 兼容回滚绝不恢复数据库。
      expect(result.trace).not.toContain("psql");
    });

    it("refuses an incompatible automatic rollback and preserves the backup path", async () => {
      const result = await runScript({
        health: "503",
        appliedManifest: {
          schemaVersion: "new",
          migrations: [
            { tag: "0001_a", when: 1 },
            { tag: "0002_b", when: 2 },
          ],
        },
        targetManifest: { schemaVersion: "old", migrations: [{ tag: "0001_a", when: 1 }] },
      });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("schema_incompatible");
      expect(result.stdout).toContain("0002_b");
      expect(result.stdout).toContain("数据库未做任何恢复");
      const recreations = result.trace
        .split("\n")
        .filter((line) => line.includes(" up -d "));
      expect(recreations).toHaveLength(1);
      expect(result.trace).not.toContain("psql");
    });

    it("stops writers and restores the backup on an explicitly confirmed restore rollback", async () => {
      const result = await runScript({
        rollback: true,
        mode: "restore",
        appliedManifest: {
          schemaVersion: "new",
          migrations: [
            { tag: "0001_a", when: 1 },
            { tag: "0002_b", when: 2 },
          ],
        },
        targetManifest: { schemaVersion: "old", migrations: [{ tag: "0001_a", when: 1 }] },
      });
      if (result.code !== 0) throw new Error(result.stdout + result.stderr);
      const helper = helperRun(result.trace);
      expect(helper).toBeDefined();
      expect(helper).toContain("-v /var/run/docker.sock:/var/run/docker.sock:ro");
      // 备份在命名卷里：helper 复用当前 api 的卷，不能把 /app/backups 当宿主机路径挂载。
      expect(helper).toContain("--volumes-from fixture-api-container");
      const originalEnvB64 = helper?.match(/APRISM_ORIGINAL_ENV_B64=([A-Za-z0-9+/=]+)/)?.[1] ?? "";
      const targetEnvB64 = helper?.match(/APRISM_UPDATE_ENV_B64=([A-Za-z0-9+/=]+)/)?.[1] ?? "";
      // 脚本开头已把当前 env 的 IMAGE_TAG 改成目标版本；original env 必须显式写回旧 tag。
      expect(Buffer.from(originalEnvB64, "base64").toString("utf8")).toContain("IMAGE_TAG=v1.2.15\n");
      expect(Buffer.from(targetEnvB64, "base64").toString("utf8")).toContain("IMAGE_TAG=v1.2.17\n");
      expect(helper).toContain("--entrypoint /bin/sh");
      expect(helper).toContain("psql -v ON_ERROR_STOP=1");
      expect(helper).toContain("stop api");
      expect(helper).toContain("up -d --force-recreate --no-deps api");
      // 失败分支不仅要恢复 api，还要把被停掉的 web/worker 一起拉回来。
      expect(helper).toContain("restarting original stack");
      expect(helper?.match(/up -d --force-recreate --no-deps\s+web/g)).toHaveLength(2);
      expect(helper?.indexOf(" stop api ")).toBeLessThan(helper?.indexOf(" psql ") ?? -1);
      expect(helper?.indexOf(" psql ")).toBeLessThan(helper?.lastIndexOf("up -d --force-recreate --no-deps api") ?? -1);
      expect(result.stdout).toContain("数据库恢复任务已启动");
      expect(result.stdout).toContain("破坏性恢复");
      // 恢复动作只能出现在 detached updater 的脚本里，不能由当前进程直接停 api。
      const directStops = result.trace
        .split("\n")
        .filter((line) => line.includes("docker compose") && line.includes("stop api") && !line.includes("docker run"));
      expect(directStops).toHaveLength(0);
      expect(result.stdout).not.toContain("数据库已恢复");
    });

    it("rejects restore paths outside the backup directory before invoking Docker", async () => {
      const result = await runScript({
        rollback: true,
        mode: "restore",
        backupFile: join(tmpdir(), "outside-backup.sql"),
      });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("备份文件必须位于");
      expect(result.trace).not.toContain("--env APRISM_UPDATE_ENV_B64");
      expect(result.trace).not.toContain("stop api");
      expect(result.trace).not.toContain("psql");
    });

    it("switches the image without any database restore for a compatible rollback", async () => {
      const result = await runScript({
        rollback: true,
        mode: "compatible",
        appliedManifest: { schemaVersion: "new", migrations: [{ tag: "0001_a", when: 1 }] },
        targetManifest: {
          schemaVersion: "old",
          migrations: [
            { tag: "0001_a", when: 1 },
            { tag: "0002_b", when: 2 },
          ],
        },
      });
      if (result.code !== 0) throw new Error(result.stdout + result.stderr);
      expect(result.stdout).toContain("数据库保留，新数据不丢");
      // 没有令牌时无法调用冒烟接口，必须明确说明没有验证。
      expect(result.stdout).toContain("冒烟检查已跳过");
      expect(result.trace).not.toContain("psql");
      expect(result.trace).not.toContain(" stop ");
      expect(result.envFile).toContain("IMAGE_TAG=v1.2.17\n");
    });

    it("refuses a compatible rollback whose schema check fails", async () => {
      const result = await runScript({
        rollback: true,
        mode: "compatible",
        appliedManifest: {
          schemaVersion: "new",
          migrations: [
            { tag: "0001_a", when: 1 },
            { tag: "0002_b", when: 2 },
          ],
        },
        targetManifest: { schemaVersion: "old", migrations: [{ tag: "0001_a", when: 1 }] },
      });
      expect(result.code).not.toBe(0);
      expect(result.stdout).toContain("回滚被拒绝");
      expect(result.stdout).toContain("schema_incompatible");
      expect(result.trace).not.toContain(" docker compose ");
      expect(result.trace).not.toContain("psql");
    });

    it("dry-run performs no Docker actions and does not overwrite the generated environment", async () => {
      const result = await runScript({ dryRun: true });
      expect(result.code).toBe(0);
      expect(result.trace).toBe("");
      expect(result.envFile).toBe("");
    });

    it.each(["v1.2.17;false", "v1.2.17\nlatest", "v1.2.17\n"])(
      "rejects malformed direct script targets (%j)",
      async (target) => {
        const result = await runScript({ target });
        expect(result.code).not.toBe(0);
        expect(result.trace).toBe("");
        expect(result.envFile).toBe("");
      },
    );
  },
);
