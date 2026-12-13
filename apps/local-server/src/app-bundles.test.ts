import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalApiError } from "./api-error.js";
import { ACTIVE_FILE, BUNDLES_DIR, listBundles, selectBundle, type BundleContext } from "./app-bundles.js";

let dataDir: string;
let raw: DatabaseSync;

function addBundle(version: string, migrations: string[], overrides: { minShellVersion?: string; tamper?: boolean } = {}) {
  const dir = join(dataDir, BUNDLES_DIR, version);
  mkdirSync(dir, { recursive: true });
  const code = `// bundle ${version}`;
  writeFileSync(join(dir, "local-server.mjs"), overrides.tamper ? `${code}\nevil()` : code);
  writeFileSync(
    join(dir, "bundle-manifest.json"),
    JSON.stringify({
      version,
      migrations,
      minShellVersion: overrides.minShellVersion ?? "1.0.0",
      sha256: createHash("sha256").update(code).digest("hex"),
    }),
  );
}

const ctx = (): BundleContext => ({ dataDir, currentVersion: "1.3.0", shellVersion: "1.3.0" });
const applied = ["0000_init.sql", "0001_fts.sql", "0002_embedding.sql"];

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "aprism-bundles-"));
  raw = new DatabaseSync(":memory:");
  raw.exec("CREATE TABLE __sqlite_migrations (name TEXT PRIMARY KEY, applied_at INTEGER)");
  for (const name of applied) raw.prepare("INSERT INTO __sqlite_migrations VALUES (?, 0)").run(name);
  raw.exec("CREATE TABLE analysis_tasks (id TEXT PRIMARY KEY, status TEXT)");
});
afterEach(() => {
  raw.close();
  rmSync(dataDir, { recursive: true, force: true });
});

describe("listBundles", () => {
  it("marks bundles by how they relate to the applied migrations", () => {
    addBundle("1.3.0", applied);
    addBundle("1.2.0", applied.slice(0, 2));
    addBundle("1.1.0", applied, { minShellVersion: "9.0.0" });
    addBundle("1.0.0", applied, { tamper: true });
    const result = Object.fromEntries(listBundles(ctx(), applied).map((b) => [b.version, b]));
    expect(result["1.3.0"]).toMatchObject({ status: "compatible", current: true });
    expect(result["1.2.0"]).toMatchObject({ status: "breaking", missingMigrations: ["0002_embedding.sql"] });
    expect(result["1.1.0"]?.status).toBe("shell_too_old");
    expect(result["1.0.0"]?.status).toBe("hash_mismatch");
  });

  it("returns newest first and nothing when no archive exists", () => {
    expect(listBundles(ctx(), applied)).toEqual([]);
    addBundle("1.2.0", applied);
    addBundle("1.10.0", applied);
    expect(listBundles(ctx(), applied).map((b) => b.version)).toEqual(["1.10.0", "1.2.0"]);
  });
});

describe("selectBundle", () => {
  const reason = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof LocalApiError ? error.reason : String(error);
    }
    return null;
  };

  it("writes active.json for a compatible older bundle", () => {
    addBundle("1.2.0", applied);
    selectBundle(ctx(), raw, "1.2.0");
    const active = JSON.parse(readFileSync(join(dataDir, BUNDLES_DIR, ACTIVE_FILE), "utf8"));
    expect(active).toMatchObject({ version: "1.2.0", shell: "1.3.0" });
  });

  it("refuses a bundle that does not know the applied migrations and leaves no selection", () => {
    addBundle("1.2.0", applied.slice(0, 2));
    expect(reason(() => selectBundle(ctx(), raw, "1.2.0"))).toBe("bundle_schema_incompatible");
    expect(existsSync(join(dataDir, BUNDLES_DIR, ACTIVE_FILE))).toBe(false);
  });

  it.each([
    ["tampered file", () => addBundle("1.2.0", applied, { tamper: true }), "1.2.0", "bundle_corrupt"],
    ["shell too old", () => addBundle("1.2.0", applied, { minShellVersion: "9.0.0" }), "1.2.0", "bundle_shell_too_old"],
    ["missing", () => undefined, "1.2.0", "bundle_not_found"],
    ["running version", () => addBundle("1.3.0", applied), "1.3.0", "bundle_already_active"],
    ["invalid version", () => undefined, "../x", "invalid_version"],
  ])("refuses %s", (_name, setup, version, expected) => {
    setup();
    expect(reason(() => selectBundle(ctx(), raw, version))).toBe(expected);
    expect(existsSync(join(dataDir, BUNDLES_DIR, ACTIVE_FILE))).toBe(false);
  });

  it.each(["leased", "running", "publishing"])("waits for %s tasks to finish", (status) => {
    addBundle("1.2.0", applied);
    raw.prepare("INSERT INTO analysis_tasks VALUES ('t1', ?)").run(status);
    expect(reason(() => selectBundle(ctx(), raw, "1.2.0"))).toBe("tasks_running");
    expect(existsSync(join(dataDir, BUNDLES_DIR, ACTIVE_FILE))).toBe(false);
  });

  it("does not treat a failed migrations read as an empty set", () => {
    addBundle("1.2.0", applied.slice(0, 1));
    raw.exec("DROP TABLE __sqlite_migrations");
    expect(reason(() => selectBundle(ctx(), raw, "1.2.0"))).toBe("migrations_unreadable");
    expect(existsSync(join(dataDir, BUNDLES_DIR, ACTIVE_FILE))).toBe(false);
  });
});
