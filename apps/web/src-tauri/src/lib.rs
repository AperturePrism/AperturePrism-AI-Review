// 一套壳跑三端：直接加载 apps/web 的 dist 产物，额外职责只有深链与外部浏览器。
//
// 本地单机版：Android 上由 local_server 模块拉起内嵌 Node 运行时，监听
// 127.0.0.1 并由 Node 自报端口；桌面端不启动本地服务。
// Rust 只负责进程生命周期，不承载业务逻辑。

use tauri::Manager;

mod apk_install;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod apk_signature;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod bundle_store;
mod local_server;
mod safe_area;

/// 前端通过 invoke 获取本地后端地址；端口取自实际启动的本地服务。
///
/// 仅 Android 打包了内嵌 Node。桌面端返回 Err，前端因此不会把请求
/// 指向 127.0.0.1（否则会泄露 bearer token 给同机抢占端口的进程）。
#[tauri::command]
fn local_api_base(
    state: tauri::State<'_, local_server::LocalServerState>,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        match state.port() {
            Some(port) => Ok(format!("http://127.0.0.1:{port}")),
            None => Err("local backend is not running".to_string()),
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = state;
        Err("local backend is only available on Android".to_string())
    }
}

/// 本地服务的一次性访问令牌；仅 Android 可用。
#[tauri::command]
fn local_api_token(
    state: tauri::State<'_, local_server::LocalServerState>,
) -> Result<String, String> {
    #[cfg(target_os = "android")]
    {
        state
            .token()
            .ok_or_else(|| "local backend is not running".to_string())
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = state;
        Err("local backend is only available on Android".to_string())
    }
}

/// 回滚服务包后重启本地服务；返回新端口（令牌也会重新生成，前端需重新读取）。仅 Android 可用。
#[tauri::command]
fn restart_local_server(app: tauri::AppHandle) -> Result<u16, String> {
    local_server::restart(&app)?
        .ok_or_else(|| "local backend is only available on Android".to_string())
}

/// 当前运行平台（"android" | "desktop"）。
/// 前端不用 WebView 的 UA 猜平台：部分华为等 Android WebView 的 UA 不含 "Android"，
/// 按 UA 判断会误把 Android 专属入口（应用内更新、服务包回退等）藏掉。
#[tauri::command]
fn app_platform() -> &'static str {
    if cfg!(target_os = "android") {
        "android"
    } else {
        "desktop"
    }
}

/// 当前窗口被系统栏（状态栏 / 导航栏 / 刘海）遮挡的安全区，单位 dp（= CSS px）。
/// 返回 `[top, right, bottom, left]`；内容没有和系统栏重叠的那条边为 0。
/// WebView 里 `env(safe-area-inset-*)` 在 Android 上多为 0，前端用该命令写入 `--safe-*`。
#[tauri::command]
fn window_insets() -> [f32; 4] {
    safe_area::window_insets()
}

/// 把已下载的更新包交给系统安装器（覆盖安装）；仅 Android 可用。
///
/// 覆盖安装前先停掉内嵌 Node：否则安装流程中仍有进程占用旧安装包里的文件。
/// 安装成功时 APP 进程会被系统终止，重新打开后由 setup 重新拉起本地服务；
/// 没能拉起系统安装界面（权限/签名问题）时立即恢复本地服务，APP 仍可继续使用。
#[tauri::command]
fn android_install_apk(app: tauri::AppHandle, file: String) -> Result<(), String> {
    let data_dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let apk = apk_install::validate_apk_path(&data_dir, &file)?;
    #[cfg(target_os = "android")]
    {
        // FileProvider 只暴露 <dataDir>/files；先复制到 files/updates 再安装。
        let apk = apk_install::stage_for_install(&data_dir, &apk)?;
        local_server::stop(&app);
        let result = apk_install::install(&apk);
        if result.is_err() {
            // 用户取消安装时不会走到这里（startActivity 已经成功）：
            // 那种情况只能靠重新打开 APP 恢复本地服务，界面上有对应提示。
            match local_server::restart(&app) {
                Ok(Some(port)) => {
                    eprintln!("[aprism] local backend restarted on 127.0.0.1:{port}")
                }
                Ok(None) => {}
                Err(error) => eprintln!("[aprism] local backend restart failed: {error}"),
            }
        }
        result
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = apk;
        Err("apk install is only available on Android".to_string())
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Android 上没有单实例插件，builder 无需可变。
    #[cfg_attr(not(desktop), allow(unused_mut))]
    let mut builder = tauri::Builder::default();
    // Windows/Linux 的深链会拉起新进程；单实例插件负责把它转发给已运行的窗口。
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|_app, _argv, _cwd| {}));
    }
    let app = builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_opener::init())
        .manage(local_server::LocalServerState::default())
        .invoke_handler(tauri::generate_handler![
            local_api_base,
            local_api_token,
            android_install_apk,
            restart_local_server,
            app_platform,
            window_insets,
        ])
        .setup(|app| {
            // 开发环境（未经过安装包）需要运行时注册协议；安装包由打包器写入注册表。
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.deep_link().register_all()?;
            }

            // Android：拉起内嵌 Node；桌面端 start 返回 None，不启动本地服务。
            // 启动失败只记录日志，不让 APP 崩溃。
            match local_server::start(app.handle()) {
                Ok(Some(port)) => {
                    eprintln!("[aprism] local backend ready on 127.0.0.1:{port}")
                }
                Ok(None) => {}
                Err(err) => eprintln!("[aprism] local backend start failed: {err}"),
            }

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| match event {
        // 退出时 kill + wait 内嵌 Node，避免僵尸进程。
        tauri::RunEvent::Exit => {
            app_handle
                .state::<local_server::LocalServerState>()
                .stop();
        }
        // 回到前台时兜底自愈：覆盖安装前会先停掉内嵌 Node，用户取消安装后
        // 进程还活着但本地服务已经停了，这里重新拉起，不必彻底退出重开 APP。
        tauri::RunEvent::Resumed => {
            let state = app_handle.state::<local_server::LocalServerState>();
            if state.port().is_some() {
                return;
            }
            match local_server::start(&app_handle) {
                Ok(Some(port)) => {
                    eprintln!("[aprism] local backend resumed on 127.0.0.1:{port}")
                }
                Ok(None) => {}
                Err(error) => eprintln!("[aprism] local backend resume failed: {error}"),
            }
        }
        _ => {}
    });
}
