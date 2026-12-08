/**
 * 本地模式的凭据主密钥（CREDENTIAL_MASTER_KEY）。
 *
 * Tauri 只注入 AP_* 变量，APP 首次启动时没有主密钥。这里在 AP_DATA_DIR 下
 * 生成并持久化一个 32 字节随机 base64 密钥，供 provider 凭据与 GitHub PAT
 * 的 AES-GCM 加解密复用；重启后读回同一个文件即可解密已有数据。
 * 若外部（Rust/运维）已注入 CREDENTIAL_MASTER_KEY，则始终优先使用它。
 */
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

export const CREDENTIAL_KEY_FILENAME = "credential.key";

/** 主密钥文件在 POSIX 下只允许当前用户读写；Windows 忽略 mode。 */
function restrictPermissions(path: string): void {
  if (process.platform === "win32") return;
  try {
    chmodSync(path, 0o600);
  } catch {
    // 只读挂载等场景无法收紧权限，不阻断启动。
  }
}

/** 校验是否为可用的 32 字节 base64 密钥（与 createCredentialCipher 一致）。 */
export function isValidCredentialMasterKey(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  try {
    return Buffer.from(value, "base64").length === 32;
  } catch {
    return false;
  }
}

/**
 * 解析主密钥：env 优先；否则读取 `<dataDir>/credential.key`；
 * 不存在或内容不可用时生成新密钥并写入文件。
 */
export function loadOrCreateCredentialMasterKey(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const fromEnv = (env.CREDENTIAL_MASTER_KEY ?? "").trim();
  if (fromEnv.length > 0) return fromEnv;

  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, CREDENTIAL_KEY_FILENAME);
  if (existsSync(file)) {
    const existing = readFileSync(file, "utf8").trim();
    if (isValidCredentialMasterKey(existing)) {
      restrictPermissions(file);
      return existing;
    }
    // 文件损坏时无法解密旧密文，只能重新生成（后续写入会使用新密钥）。
  }

  const generated = randomBytes(32).toString("base64");
  writeFileSync(file, generated, { encoding: "utf8", mode: 0o600 });
  restrictPermissions(file);
  return generated;
}
