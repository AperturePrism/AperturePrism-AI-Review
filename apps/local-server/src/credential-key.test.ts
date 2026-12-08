import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CREDENTIAL_KEY_FILENAME,
  isValidCredentialMasterKey,
  loadOrCreateCredentialMasterKey,
} from "./credential-key.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "aprism-credential-key-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("credential master key", () => {
  it("生成 32 字节 base64 的 credential.key 并在重启后复用", () => {
    const dir = tempDir();
    const env: NodeJS.ProcessEnv = {};
    const first = loadOrCreateCredentialMasterKey(dir, env);

    expect(isValidCredentialMasterKey(first)).toBe(true);
    expect(Buffer.from(first, "base64")).toHaveLength(32);

    const file = join(dir, CREDENTIAL_KEY_FILENAME);
    expect(readFileSync(file, "utf8").trim()).toBe(first);

    // 新进程（空 env）读回同一个文件，保证已有密文仍可解密。
    const second = loadOrCreateCredentialMasterKey(dir, {});
    expect(second).toBe(first);

    if (process.platform !== "win32") {
      expect(statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it("env 已注入时优先使用 env，且不写文件", () => {
    const dir = tempDir();
    const key = Buffer.alloc(32, 7).toString("base64");
    const resolved = loadOrCreateCredentialMasterKey(dir, {
      CREDENTIAL_MASTER_KEY: key,
    });
    expect(resolved).toBe(key);
    expect(() => statSync(join(dir, CREDENTIAL_KEY_FILENAME))).toThrow();
  });

  it("文件内容损坏时重新生成可用密钥", () => {
    const dir = tempDir();
    writeFileSync(join(dir, CREDENTIAL_KEY_FILENAME), "not-a-valid-key");
    const generated = loadOrCreateCredentialMasterKey(dir, {});
    expect(isValidCredentialMasterKey(generated)).toBe(true);
  });
});
