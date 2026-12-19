// APP 覆盖安装：把本地服务下载好的 APK 交给系统安装器。
//
// 只处理 <app_data_dir>/updates 下的 .apk；覆盖安装要求新旧 APK 同一签名，
// 否则系统安装器会拒绝，APP 不会被破坏。
use std::fs;
use std::path::{Path, PathBuf};

/// 校验待安装文件：必须是 updates 目录下的 .apk，且解析符号链接后仍在该目录内。
pub fn validate_apk_path(data_dir: &Path, file: &str) -> Result<PathBuf, String> {
    let updates = data_dir
        .join("updates")
        .canonicalize()
        .map_err(|_| "updates directory is missing".to_string())?;
    let candidate = Path::new(file)
        .canonicalize()
        .map_err(|_| "apk file is missing".to_string())?;
    let is_apk = candidate
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("apk"));
    if !is_apk || candidate.parent() != Some(updates.as_path()) {
        return Err("apk file is outside the updates directory".to_string());
    }
    Ok(candidate)
}

/// 把更新包复制到 FileProvider 的可见根目录。
///
/// Android 的 FileProvider 配置为 `<files-path path="updates/">`，即只暴露
/// `<dataDir>/files/updates`；而本地服务把 APK 下载到 `<dataDir>/updates`。
/// 直接对后者调用 `getUriForFile` 会报「找不到配置根」，安装器也就打不开安装包。
/// 安装前复制到 files/updates（保留原文件，失败后还能重试），并清理上一次的旧包。
pub fn stage_for_install(data_dir: &Path, apk: &Path) -> Result<PathBuf, String> {
    let staging = data_dir.join("files").join("updates");
    fs::create_dir_all(&staging).map_err(|e| format!("create staging dir failed: {e}"))?;
    let name = apk
        .file_name()
        .ok_or_else(|| "apk file name is missing".to_string())?;
    let target = staging.join(name);
    if let Ok(entries) = fs::read_dir(&staging) {
        for entry in entries.flatten() {
            let path = entry.path();
            let stale_apk = path
                .extension()
                .and_then(|ext| ext.to_str())
                .is_some_and(|ext| ext.eq_ignore_ascii_case("apk"));
            if path != target && stale_apk {
                let _ = fs::remove_file(path);
            }
        }
    }
    fs::copy(apk, &target).map_err(|e| format!("stage apk failed: {e}"))?;
    target
        .canonicalize()
        .map_err(|e| format!("staged apk is missing: {e}"))
}

/// 拉起系统安装界面。未授予「安装未知应用」时改为打开该权限的设置页，并返回
/// `install_permission_required`，用户授权后再点一次即可。
#[cfg(target_os = "android")]
pub fn install(file: &Path) -> Result<(), String> {
    use jni::objects::{JClass, JObject, JString, JValue};

    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }.map_err(|e| e.to_string())?;
    let mut env = vm.attach_current_thread().map_err(|e| e.to_string())?;
    let activity = unsafe { JObject::from_raw(ctx.context().cast()) };

    let result = (|| -> jni::errors::Result<Result<(), String>> {
        let pm = env
            .call_method(
                &activity,
                "getPackageManager",
                "()Landroid/content/pm/PackageManager;",
                &[],
            )?
            .l()?;
        let package = JString::from(
            env.call_method(&activity, "getPackageName", "()Ljava/lang/String;", &[])?
                .l()?,
        );
        let package_name: String = env.get_string(&package)?.into();

        // 覆盖安装要求新旧 APK 签名一致。不一致时系统安装器只会弹「应用未安装」，
        // 而且拉起安装器的调用拿不到结果，所以先自己比一次，给出能照做的提示。
        if let Some(reason) = signature_mismatch(&mut env, &activity, file) {
            return Ok(Err(reason));
        }

        // canRequestPackageInstalls 从 API 26 才有；24/25 没有「安装未知应用」的单独授权。
        let sdk_int = env
            .get_static_field("android/os/Build$VERSION", "SDK_INT", "I")?
            .i()?;
        let can_install = if sdk_int >= 26 {
            env.call_method(&pm, "canRequestPackageInstalls", "()Z", &[])?
                .z()?
        } else {
            true
        };
        if !can_install {
            let action = env.new_string("android.settings.MANAGE_UNKNOWN_APP_SOURCES")?;
            let intent = env.new_object(
                "android/content/Intent",
                "(Ljava/lang/String;)V",
                &[JValue::from(&action)],
            )?;
            let uri_text = env.new_string(format!("package:{package_name}"))?;
            let uri = env
                .call_static_method(
                    "android/net/Uri",
                    "parse",
                    "(Ljava/lang/String;)Landroid/net/Uri;",
                    &[JValue::from(&uri_text)],
                )?
                .l()?;
            env.call_method(
                &intent,
                "setData",
                "(Landroid/net/Uri;)Landroid/content/Intent;",
                &[JValue::from(&uri)],
            )?;
            // FLAG_ACTIVITY_NEW_TASK
            env.call_method(&intent, "addFlags", "(I)Landroid/content/Intent;", &[JValue::Int(0x1000_0000)])?;
            env.call_method(&activity, "startActivity", "(Landroid/content/Intent;)V", &[JValue::from(&intent)])?;
            return Ok(Err("install_permission_required".to_string()));
        }

        let path = env.new_string(file.to_string_lossy())?;
        let file_obj = env.new_object(
            "java/io/File",
            "(Ljava/lang/String;)V",
            &[JValue::from(&path)],
        )?;
        let authority = env.new_string(format!("{package_name}.fileprovider"))?;
        // 非主线程里 FindClass 找不到 APP 自带的类，必须经 Activity 的类加载器。
        let loader = env
            .call_method(&activity, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
            .l()?;
        let class_name = env.new_string("androidx.core.content.FileProvider")?;
        let provider = JClass::from(
            env.call_method(
                &loader,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                &[JValue::from(&class_name)],
            )?
            .l()?,
        );
        let uri = env
            .call_static_method(
                &provider,
                "getUriForFile",
                "(Landroid/content/Context;Ljava/lang/String;Ljava/io/File;)Landroid/net/Uri;",
                &[
                    JValue::from(&activity),
                    JValue::from(&authority),
                    JValue::from(&file_obj),
                ],
            )?
            .l()?;

        let action = env.new_string("android.intent.action.VIEW")?;
        let intent = env.new_object(
            "android/content/Intent",
            "(Ljava/lang/String;)V",
            &[JValue::from(&action)],
        )?;
        let mime = env.new_string("application/vnd.android.package-archive")?;
        env.call_method(
            &intent,
            "setDataAndType",
            "(Landroid/net/Uri;Ljava/lang/String;)Landroid/content/Intent;",
            &[JValue::from(&uri), JValue::from(&mime)],
        )?;
        // FLAG_GRANT_READ_URI_PERMISSION | FLAG_ACTIVITY_NEW_TASK
        env.call_method(&intent, "addFlags", "(I)Landroid/content/Intent;", &[JValue::Int(0x1 | 0x1000_0000)])?;
        env.call_method(&activity, "startActivity", "(Landroid/content/Intent;)V", &[JValue::from(&intent)])?;
        Ok(Ok(()))
    })();

    match result {
        Ok(inner) => inner,
        Err(err) => {
            // 失败时 JVM 里可能挂着未处理的异常，不清掉会影响后续 JNI 调用。
            let _ = env.exception_clear();
            Err(format!("install failed: {err}"))
        }
    }
}

/// 已安装 APK 与待安装 APK 的签名证书不一致时返回错误码，交给前端翻成人话。
/// 任何一步读不到（老系统、非标准签名）都返回 None：宁可让系统安装器照着原逻辑
/// 拒绝，也不要因为解析失败拦住本来能装的包。
#[cfg(target_os = "android")]
fn signature_mismatch(
    env: &mut jni::JNIEnv<'_>,
    activity: &jni::objects::JObject<'_>,
    file: &Path,
) -> Option<String> {
    use jni::objects::JString;

    let code_path = env
        .call_method(
            activity,
            "getPackageCodePath",
            "()Ljava/lang/String;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let code_path: String = env.get_string(&JString::from(code_path)).ok()?.into();
    let installed = crate::apk_signature::cert_sha256(Path::new(&code_path))?;
    let update = crate::apk_signature::cert_sha256(file)?;
    (installed != update).then(|| "apk_signature_mismatch".to_string())
}

#[cfg(test)]
mod tests {
    use super::{stage_for_install, validate_apk_path};
    use std::fs;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("aprism-apk-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("updates")).unwrap();
        dir
    }

    #[test]
    fn accepts_apk_inside_updates() {
        let dir = scratch("ok");
        let apk = dir.join("updates").join("a.apk");
        fs::write(&apk, b"x").unwrap();
        assert!(validate_apk_path(&dir, apk.to_str().unwrap()).is_ok());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_other_locations_and_extensions() {
        let dir = scratch("bad");
        let outside = dir.join("b.apk");
        let wrong_ext = dir.join("updates").join("c.txt");
        fs::write(&outside, b"x").unwrap();
        fs::write(&wrong_ext, b"x").unwrap();
        assert!(validate_apk_path(&dir, outside.to_str().unwrap()).is_err());
        assert!(validate_apk_path(&dir, wrong_ext.to_str().unwrap()).is_err());
        let traversal = format!("{}/updates/../b.apk", dir.display());
        assert!(validate_apk_path(&dir, &traversal).is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn stages_apk_under_files_dir_and_removes_old_packages() {
        let dir = scratch("stage");
        let apk = dir.join("updates").join("AperturePrism-1.4.0.apk");
        fs::write(&apk, b"new-apk").unwrap();
        let staging = dir.join("files").join("updates");
        fs::create_dir_all(&staging).unwrap();
        let stale = staging.join("AperturePrism-1.3.0.apk");
        fs::write(&stale, b"old").unwrap();

        let staged = stage_for_install(&dir, &apk).unwrap();
        assert_eq!(
            staged,
            staging
                .join("AperturePrism-1.4.0.apk")
                .canonicalize()
                .unwrap()
        );
        assert_eq!(fs::read(&staged).unwrap(), b"new-apk");
        assert!(!stale.exists());
        // 原文件保留，安装失败后还能重试。
        assert!(apk.exists());
        let _ = fs::remove_dir_all(&dir);
    }
}
