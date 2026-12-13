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

/// 读取 `active.json`：只有「壳版本一致且服务包文件存在」才返回 (版本, 脚本路径)。
pub fn active_bundle(data_dir: &Path, shell_version: &str) -> Option<(String, PathBuf)> {
    let text = fs::read_to_string(data_dir.join(BUNDLES_DIR).join(ACTIVE_FILE)).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let version = value.get("version")?.as_str()?;
    let shell = value.get("shell")?.as_str()?;
    if shell != shell_version || !valid_version(version) {
        return None;
    }
    let script = data_dir.join(BUNDLES_DIR).join(version).join(BUNDLE_FILE);
    script.is_file().then(|| (version.to_string(), script))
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
        archive_embedded(&dir, "1.0.0", "code", "{}").unwrap();
        let active = dir.join("bundles/active.json");
        fs::write(&active, r#"{"version":"1.0.0","shell":"1.3.0"}"#).unwrap();
        assert_eq!(active_bundle(&dir, "1.3.0").map(|b| b.0).as_deref(), Some("1.0.0"));
        assert!(active_bundle(&dir, "1.4.0").is_none());
        fs::write(&active, r#"{"version":"9.9.9","shell":"1.3.0"}"#).unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_none());
        fs::write(&active, r#"{"version":"../../x","shell":"1.3.0"}"#).unwrap();
        assert!(active_bundle(&dir, "1.3.0").is_none());
        clear_active(&dir);
        assert!(!active.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
