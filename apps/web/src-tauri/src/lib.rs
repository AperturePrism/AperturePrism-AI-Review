// 一套壳跑三端：直接加载 apps/web 的 dist 产物，额外职责只有深链与外部浏览器。
//
// 本地单机版：Android 上由 local_server 模块拉起内嵌 Node 运行时，监听
// 127.0.0.1 上的协商端口并提供 /health/live 等本地 HTTP 接口。
// Rust 只负责进程生命周期，不承载业务逻辑。

use tauri::Manager;

mod local_server;

/// 前端通过 invoke 获取本地后端地址；端口取自实际启动的本地服务。
#[tauri::command]
fn local_api_base(state: tauri::State<'_, local_server::LocalServerState>) -> String {
    format!("http://127.0.0.1:{}", state.port())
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
        .invoke_handler(tauri::generate_handler![local_api_base])
        .setup(|app| {
            // 开发环境（未经过安装包）需要运行时注册协议；安装包由打包器写入注册表。
            #[cfg(any(windows, target_os = "linux"))]
            {
                use tauri_plugin_deep_link::DeepLinkExt;
                app.deep_link().register_all()?;
            }

            // Android：拉起内嵌 Node；桌面端 start 返回 None，暂不启动本地服务。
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

    app.run(|app_handle, event| {
        // 退出时 kill + wait 内嵌 Node，避免僵尸进程。
        if let tauri::RunEvent::Exit = event {
            app_handle
                .state::<local_server::LocalServerState>()
                .stop();
        }
    });
}
