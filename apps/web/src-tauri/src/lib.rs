// 一套壳跑三端：直接加载 apps/web 的 dist 产物，额外职责只有深链与外部浏览器。
//
// 本地单机版（PR-0 spike）：Android 上额外拉起一个内嵌的 Node 运行时，
// 由它监听 127.0.0.1:37901，提供 /health/live 等本地 HTTP 接口。
// Rust 只负责进程生命周期，不承载业务逻辑。

use tauri::Manager;

/// 本地后端端口。后续会和 Rust 的端口协商合并，PR-0 先固定。
const LOCAL_API_PORT: u16 = 37901;

/// 前端通过 invoke 获取本地后端地址。
#[tauri::command]
fn local_api_base() -> String {
    format!("http://127.0.0.1:{LOCAL_API_PORT}")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let mut builder = tauri::Builder::default();
    // Windows/Linux 的深链会拉起新进程；单实例插件负责把它转发给已运行的窗口。
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}));
    }
    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![local_api_base])
        .setup(|app| {
            // 开发环境（未经过安装包）需要运行时注册协议；安装包由打包器写入注册表。
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.deep_link().register_all()?;
            }

            // Android：拉起内嵌 Node（jniLibs 里的 libnode.so）。
            #[cfg(target_os = "android")]
            {
                match spawn_local_backend(app.handle()) {
                    Ok(()) => eprintln!("[aprism] local backend spawned"),
                    Err(err) => eprintln!("[aprism] local backend spawn failed: {err}"),
                }
            }

            let _ = app;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

/// 从 ApplicationInfo.nativeLibraryDir 取得 native 库目录。
///
/// Android 10+ 只允许从 nativeLibraryDir 执行二进制，因此 Node 必须作为
/// jniLibs 里的 `libnode.so` 随 APK 分发，不能放 assets 或应用私有目录。
#[cfg(target_os = "android")]
fn android_native_lib_dir() -> Option<String> {
    let ctx = ndk_context::android_context();
    let vm = unsafe { jni::JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
    let mut env = vm.attach_current_thread().ok()?;
    let activity = unsafe { jni::objects::JObject::from_raw(ctx.context().cast()) };
    let app_info = env
        .call_method(
            &activity,
            "getApplicationInfo",
            "()Landroid/content/pm/ApplicationInfo;",
            &[],
        )
        .ok()?
        .l()
        .ok()?;
    let dir = env
        .get_field(
            &app_info,
            "nativeLibraryDir",
            "Ljava/lang/String;",
        )
        .ok()?
        .l()
        .ok()?;
    let jstr = jni::objects::JString::from(dir);
    let dir: String = env.get_string(&jstr).ok()?.into();
    Some(dir)
}

/// 启动内嵌 Node：把 JS 入口写到应用数据目录，再执行 nativeLibraryDir 下的 libnode.so。
#[cfg(target_os = "android")]
fn spawn_local_backend(app: &tauri::AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    use std::process::{Command, Stdio};

    let native_dir = android_native_lib_dir().ok_or("nativeLibraryDir unavailable")?;
    let node_exe = format!("{native_dir}/libnode.so");

    let data_dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    let script_path = data_dir.join("local-server.mjs");
    std::fs::write(&script_path, include_str!("../assets/local-server.mjs"))?;

    let stdout = std::fs::File::create(data_dir.join("backend.log"))?;
    let stderr = stdout.try_clone()?;

    let mut child = Command::new(&node_exe)
        .arg(&script_path)
        .current_dir(&data_dir)
        .env("AP_PORT", LOCAL_API_PORT.to_string())
        .env("AP_DATA_DIR", &data_dir)
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr))
        .spawn()?;

    // PR-0：进程随 APP 生命周期存在，Rust 侧不等待；PR-9 会补健康检查与重启。
    std::thread::spawn(move || {
        let _ = child.wait();
    });

    Ok(())
}
