//! 本地 HTTP 服务（内嵌 Node）生命周期管理。
//!
//! Android：把打包进 APK 的 `local-server.mjs` 写到应用数据目录，随后执行
//! `nativeLibraryDir/libnode.so`；端口在 37901..=37910 间协商后通过 `AP_PORT`
//! 注入，stdout/stderr 落到 `backend.log`。
//!
//! 桌面端本 PR 只保证编译通过：`start` 返回 `Ok(None)`，`local_api_base`
//! 回退到 127.0.0.1:37901，后续 PR 再接桌面端本地服务。

use std::sync::Mutex;

/// 端口协商起点与最多尝试数量。
const PORT_START: u16 = 37901;
#[cfg(target_os = "android")]
const PORT_ATTEMPTS: u16 = 10;

/// 保存端口与子进程，供退出时收尾。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub struct LocalServerHandle {
    pub port: u16,
    #[cfg(target_os = "android")]
    child: std::process::Child,
}

impl LocalServerHandle {
    /// Android 上 kill + wait，避免僵尸进程；其他平台没有子进程可收尾。
    fn stop(&mut self) {
        #[cfg(target_os = "android")]
        {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }
}

/// Tauri 托管的本地服务状态。
#[derive(Default)]
pub struct LocalServerState {
    inner: Mutex<Option<LocalServerHandle>>,
}

impl LocalServerState {
    /// 实际端口；未启动时返回协商起点（桌面端回退值）。
    pub fn port(&self) -> u16 {
        match self.inner.lock() {
            Ok(guard) => guard
                .as_ref()
                .map(|handle| handle.port)
                .unwrap_or(PORT_START),
            Err(_) => PORT_START,
        }
    }

    /// 退出时停止本地服务；重复调用安全。
    pub fn stop(&self) {
        let handle = self.inner.lock().ok().and_then(|mut guard| guard.take());
        if let Some(mut handle) = handle {
            handle.stop();
        }
    }
}

/// 启动本地服务。Android 返回实际端口；其他平台返回 `None`。
///
/// 失败不 panic：调用方只记录日志，APP 其余功能仍可用。
pub fn start(app: &tauri::AppHandle) -> Result<Option<u16>, String> {
    #[cfg(target_os = "android")]
    {
        start_android(app).map(Some)
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = app;
        Ok(None)
    }
}

/// 在 37901..=37910 内找一个空闲端口，随后立即释放交给 Node 绑定。
#[cfg(target_os = "android")]
fn negotiate_port() -> Result<u16, String> {
    for offset in 0..PORT_ATTEMPTS {
        let port = PORT_START + offset;
        if std::net::TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return Ok(port);
        }
    }
    Err(format!(
        "no free local port in {PORT_START}..={}",
        PORT_START + PORT_ATTEMPTS - 1
    ))
}

#[cfg(target_os = "android")]
fn start_android(app: &tauri::AppHandle) -> Result<u16, String> {
    use std::process::{Command, Stdio};
    use tauri::Manager;

    let state = app.state::<LocalServerState>();
    if let Ok(guard) = state.inner.lock() {
        if let Some(handle) = guard.as_ref() {
            return Ok(handle.port);
        }
    }

    let port = negotiate_port()?;
    let native_dir =
        android_native_lib_dir().ok_or_else(|| "nativeLibraryDir unavailable".to_string())?;
    let node_exe = format!("{native_dir}/libnode.so");

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("app data dir unavailable: {error}"))?;
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("create data dir failed: {error}"))?;
    let script_path = data_dir.join("local-server.mjs");
    std::fs::write(&script_path, include_str!("../assets/local-server.mjs"))
        .map_err(|error| format!("write local-server.mjs failed: {error}"))?;

    let stdout = std::fs::File::create(data_dir.join("backend.log"))
        .map_err(|error| format!("open backend.log failed: {error}"))?;
    let stderr = stdout
        .try_clone()
        .map_err(|error| format!("clone backend.log failed: {error}"))?;

    let child = Command::new(&node_exe)
        .arg(&script_path)
        .current_dir(&data_dir)
        .env("AP_PORT", port.to_string())
        .env("AP_DATA_DIR", &data_dir)
        .stdout(Stdio::from(stdout))
        .stderr(Stdio::from(stderr))
        .spawn()
        .map_err(|error| format!("spawn {node_exe} failed: {error}"))?;

    let mut handle = LocalServerHandle { port, child };

    if let Err(error) = wait_for_health(port) {
        handle.stop();
        return Err(error);
    }

    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "local server state poisoned".to_string())?;
    *guard = Some(handle);
    Ok(port)
}

/// 最多等 15 秒；失败时由调用方 kill 子进程。
#[cfg(target_os = "android")]
fn wait_for_health(port: u16) -> Result<(), String> {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if check_health(port) {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(format!(
                "local backend health check timed out on port {port}"
            ));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// 发一个最小的 `GET /health/live`，读超时 1 秒，只看状态行是否 200。
#[cfg(target_os = "android")]
fn check_health(port: u16) -> bool {
    use std::io::{Read, Write};
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;

    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&address, Duration::from_secs(1)) else {
        return false;
    };
    if stream.set_read_timeout(Some(Duration::from_secs(1))).is_err() {
        return false;
    }
    if stream
        .set_write_timeout(Some(Duration::from_secs(1)))
        .is_err()
    {
        return false;
    }

    let request = format!(
        "GET /health/live HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buffer = [0u8; 256];
    match stream.read(&mut buffer) {
        Ok(count) if count > 0 => {
            let head = String::from_utf8_lossy(&buffer[..count]);
            head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
        }
        _ => false,
    }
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
        .get_field(&app_info, "nativeLibraryDir", "Ljava/lang/String;")
        .ok()?
        .l()
        .ok()?;
    let jstr = jni::objects::JString::from(dir);
    let dir: String = env.get_string(&jstr).ok()?.into();
    Some(dir)
}
