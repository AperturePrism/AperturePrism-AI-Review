//! 本地服务包（`local-server.mjs`）的存档与选择。
//!
//! Android 不允许降级安装旧 APK，所以回滚只能保持原生壳不动、换用旧版本的服务包：
//! - 每次启动把随壳发布的服务包存档到 `<数据目录>/bundles/<版本>/`；
//! - Node 侧（`app-bundles.ts`）校验 sha256 与迁移兼容性后写入 `bundles/active.json`；
//! - 启动时这里读取 `active.json`，只在它指向同一个壳版本、且文件存在时才使用。
//! 其余情况一律回退到随壳发布的服务包。

use std::fs;
use std::path::{Path, PathBuf};

pub const BUNDLES_DIR: &str = "bundles";
const BUNDLE_FILE: &str = "local-server.mjs";
const MANIFEST_FILE: &str = "bundle-manifest.json";
const ACTIVE_FILE: &str = "active.json";

/// 版本号只允许 `[0-9A-Za-z.-]`，防止通过 active.json 指向数据目录之外。
fn valid_version(version: &str) -> bool {
    !version.is_empty()
        && version.len() <= 64
        && !version.starts_with('.')
        && version
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}

pub fn embedded_version(manifest: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(manifest).ok()?;
    let version = value.get("version")?.as_str()?.to_string();
    valid_version(&version).then_some(version)
}

/// 把随壳发布的服务包写入存档；已有且大小一致时不重复写。
pub fn archive_embedded(
    data_dir: &Path,
    version: &str,
    script: &str,
    manifest: &str,
) -> Result<(), String> {
    if !valid_version(version) {
        return Err(format!("invalid bundle version: {version}"));
    }
    let dir = data_dir.join(BUNDLES_DIR).join(version);
    fs::create_dir_all(&dir).map_err(|e| format!("create bundle dir failed: {e}"))?;
    write_if_changed(&dir.join(BUNDLE_FILE), script)?;
    write_if_changed(&dir.join(MANIFEST_FILE), manifest)
}

fn write_if_changed(path: &Path, content: &str) -> Result<(), String> {
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() == content.len() as u64 {
            if let Ok(existing) = fs::read_to_string(path) {
                if existing == content {
                    return Ok(());
                }
            }
        }
    }
    let temp = path.with_extension("tmp");
    fs::write(&temp, content).map_err(|e| format!("write {} failed: {e}", path.display()))?;
    fs::rename(&temp, path).map_err(|e| format!("rename {} failed: {e}", path.display()))
}

const K: [u32; 64] = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

/// SHA-256（十六进制）。服务包存档的完整性校验用，不引入额外依赖。
pub fn sha256_hex(data: &[u8]) -> String {
    let mut h: [u32; 8] = [
        0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
    ];
    let mut message = data.to_vec();
    message.push(0x80);
    while message.len() % 64 != 56 {
        message.push(0);
    }
    message.extend_from_slice(&((data.len() as u64) * 8).to_be_bytes());
    for chunk in message.chunks(64) {
        let mut w = [0u32; 64];
        for (i, word) in chunk.chunks(4).enumerate() {
            w[i] = u32::from_be_bytes([word[0], word[1], word[2], word[3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let [mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh] = h;
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ (!e & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g;
            g = f;
            f = e;
            e = d.wrapping_add(t1);
            d = c;
            c = b;
            b = a;
            a = t1.wrapping_add(t2);
        }
        for (slot, value) in h.iter_mut().zip([a, b, c, d, e, f, g, hh]) {
            *slot = slot.wrapping_add(value);
        }
    }
    h.iter().map(|word| format!("{word:08x}")).collect()
}

/// 清单里的版本与目录一致，且服务包文件的 sha256 与清单一致。
fn bundle_intact(dir: &Path, version: &str) -> bool {
    let manifest = match fs::read_to_string(dir.join(MANIFEST_FILE))
        .ok()
        .and_then(|text| serde_json::from_str::<serde_json::Value>(&text).ok())
    {
        Some(value) => value,
        None => return false,
    };
    let declared_version = manifest.get("version").and_then(|v| v.as_str());
    let declared_hash = manifest.get("sha256").and_then(|v| v.as_str());
    match (declared_version, declared_hash, fs::read(dir.join(BUNDLE_FILE))) {
        (Some(v), Some(hash), Ok(bytes)) => v == version && sha256_hex(&bytes) == hash,
        _ => false,
    }
}

/// 读取 `active.json`：只有「壳版本一致且服务包文件存在」才返回 (版本, 脚本路径)。
pub fn active_bundle(data_dir: &Path, shell_version: &str) -> Option<(String, PathBuf)> {
    let text = fs::read_to_string(data_dir.join(BUNDLES_DIR).join(ACTIVE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let version = value.get("version")?.as_str()?;
    let shell = value.get("shell")?.as_str()?;
    if shell != shell_version || !valid_version(version) {
        return None;
    }
    // 启动前再校验一次清单与 sha256：存档损坏或被改动时不执行，退回随壳服务包。
    let dir = data_dir.join(BUNDLES_DIR).join(version);
    if !bundle_intact(&dir, version) {
        return None;
    }
    Some((version.to_string(), dir.join(BUNDLE_FILE)))
}

/// 选择失败或启动失败时清除选择，下次起回到随壳服务包。
pub fn clear_active(data_dir: &Path) {
    let _ = fs::remove_file(data_dir.join(BUNDLES_DIR).join(ACTIVE_FILE));
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("aprism-bundle-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn manifest_for(version: &str, script: &str) -> String {
        format!(r#"{{"version":"{version}","sha256":"{}"}}"#, sha256_hex(script.as_bytes()))
    }

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let long = vec![b'a'; 1000];
        assert_eq!(sha256_hex(&long), "41edece42d63e8d9bf515a9ba6932e1c20cbc9f5a5d134645adb5db1b9737ea3");
    }

    #[test]
    fn reads_version_from_manifest() {
        assert_eq!(embedded_version(r#"{"version":"1.3.0-beta.12"}"#).as_deref(), Some("1.3.0-beta.12"));
        assert_eq!(embedded_version(r#"{"version":"../x"}"#), None);
        assert_eq!(embedded_version("not json"), None);
    }

    #[test]
    fn archives_and_skips_unchanged_files() {
        let dir = temp_dir("archive");
        archive_embedded(&dir, "1.0.0", "code", "{}").unwrap();
        let file = dir.join("bundles/1.0.0/local-server.mjs");
        assert_eq!(fs::read_to_string(&file).unwrap(), "code");
        archive_embedded(&dir, "1.0.0", "code2", "{}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "code2");
        assert!(archive_embedded(&dir, "../evil", "x", "{}").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn active_bundle_needs_same_shell_and_existing_file() {
        let dir = temp_dir("active");
        archive_embedded(&dir, "1.0.0", "code", &manifest_for("1.0.0", "code")).unwrap();
        let active = dir.join("bundles/active.json");
        fs::write(&active, r#"{"version":"1.0.0","shell":"1.3.0"}"#).unwrap();
        assert_eq!(active_bundle(&dir, "1.3.0").map(|b| b.0).as_deref(), Some("1.0.0"));
        assert!(active_bundle(&dir, "1.4.0").is_none());
        fs::write(&active, r#"{"version":"9.9.9","shell":"1.3.0"}"#).unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_none());
        fs::write(&active, r#"{"version":"../../x","shell":"1.3.0"}"#).unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_none());
        // 存档文件被改动：不再使用。
        fs::write(&active, r#"{"version":"1.0.0","shell":"1.3.0"}"#).unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_some());
        fs::write(dir.join("bundles/1.0.0/local-server.mjs"), "tampered").unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_none());
        clear_active(&dir);
        assert!(!active.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
