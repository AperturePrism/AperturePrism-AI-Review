//! 本地 HTTP 服务（内嵌 Node）生命周期管理。
//!
//! Android：把打包进 APK 的 `local-server.mjs` 写到应用数据目录，随后执行
//! `nativeLibraryDir/libnode.so`；端口由 Node 自己绑定后以 `READY <port>`
//! 输出，Rust 读取该值（不再先探测再释放，避免端口抢占的 TOCTOU）。
//! 同时生成一次性访问令牌，先经 `AP_AUTH_TOKEN` 传给 Node，再由
//! `local_api_token` 命令下发给前端。
//!
//! 桌面端不启动本地服务：`start` 返回 `Ok(None)`，`local_api_base` 返回 Err，
//! 前端不会把请求指向 127.0.0.1。

use std::sync::Mutex;

#[cfg(target_os = "android")]
use crate::bundle_store;

/// 随壳发布的服务包及其清单（构建时由 scripts/build-local-server.mjs 生成）。
#[cfg(target_os = "android")]
const EMBEDDED_SCRIPT: &str = include_str!("../assets/local-server.mjs");
#[cfg(target_os = "android")]
const EMBEDDED_MANIFEST: &str = include_str!("../assets/local-server.manifest.json");

/// 端口协商起点（由 Node 从这里向后顺延绑定）。
#[cfg(target_os = "android")]
const PORT_START: u16 = 37901;

/// 保存端口、令牌与子进程，供退出时收尾。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub struct LocalServerHandle {
    pub port: u16,
    token: String,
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
    /// 实际端口；服务未启动时为 `None`（桌面端永远是 `None`）。
    pub fn port(&self) -> Option<u16> {
        match self.inner.lock() {
            Ok(guard) => guard.as_ref().map(|handle| handle.port),
            Err(_) => None,
        }
    }

    /// 一次性访问令牌；服务未启动时为 `None`。
    pub fn token(&self) -> Option<String> {
        match self.inner.lock() {
            Ok(guard) => guard.as_ref().map(|handle| handle.token.clone()),
            Err(_) => None,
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

/// 停掉内嵌 Node 再按当前选择（回滚到的服务包或随壳服务包）重新启动。
/// 启动失败时 `start_android` 会自己退回随壳服务包；仍失败才返回 Err。
pub fn restart(app: &tauri::AppHandle) -> Result<Option<u16>, String> {
    #[cfg(target_os = "android")]
    {
        use tauri::Manager;
        app.state::<LocalServerState>().stop();
    }
    start(app)
}

/// 停止本地服务。覆盖安装前调用：避免安装过程中仍有进程占用旧安装包里的文件。
/// 安装成功后 APP 进程会被系统终止，重新打开时由 setup 重新拉起本地服务。
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub fn stop(app: &tauri::AppHandle) {
    use tauri::Manager;
    app.state::<LocalServerState>().stop();
}

/// 生成 64 位十六进制的一次性令牌（不引入额外依赖）。
#[cfg(target_os = "android")]
fn random_token() -> String {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher, Hasher};
    use std::time::{SystemTime, UNIX_EPOCH};

    let mut token = String::with_capacity(64);
    let mut counter = 0u64;
    while token.len() < 64 {
        let mut hasher = RandomState::new().build_hasher();
        counter += 1;
        hasher.write_u64(counter);
        hasher.write_u64(
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos() as u64)
                .unwrap_or(0),
        );
        hasher.write_u32(std::process::id());
        token.push_str(&format!("{:016x}", hasher.finish()));
    }
    token.truncate(64);
    token
}

#[cfg(target_os = "android")]
fn restrict_permissions(path: &std::path::Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    if let Ok(metadata) = std::fs::metadata(path) {
        let mut permissions = metadata.permissions();
        permissions.set_mode(mode);
        let _ = std::fs::set_permissions(path, permissions);
    }
}

#[cfg(target_os = "android")]
fn start_android(app: &tauri::AppHandle) -> Result<u16, String> {
    use tauri::Manager;

    let state = app.state::<LocalServerState>();
    if let Ok(guard) = state.inner.lock() {
        if let Some(handle) = guard.as_ref() {
            return Ok(handle.port);
        }
    }

    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("app data dir unavailable: {error}"))?;
    std::fs::create_dir_all(&data_dir)
        .map_err(|error| format!("create data dir failed: {error}"))?;
    // 数据目录含数据库与会话信息，只允许本应用访问。
    restrict_permissions(&data_dir, 0o700);

    let shell_version = env!("CARGO_PKG_VERSION");
    let embedded_version = bundle_store::embedded_version(EMBEDDED_MANIFEST)
        .ok_or_else(|| "embedded bundle manifest is invalid".to_string())?;
    // 存档当前随壳发布的服务包：以后回滚时，Node 侧靠它校验并切换。存档失败不影响启动。
    if let Err(error) =
        bundle_store::archive_embedded(&data_dir, &embedded_version, EMBEDDED_SCRIPT, EMBEDDED_MANIFEST)
    {
        eprintln!("[aprism] archive bundle failed: {error}");
    }

    // 用户回滚到旧服务包时优先使用它；启动失败就清除选择，退回随壳服务包，
    // backend.log 保留，方便排查。
    if let Some((version, script)) = bundle_store::active_bundle(&data_dir, shell_version) {
        match launch_node(app, &data_dir, &script, &version, shell_version) {
            Ok(port) => return Ok(port),
            Err(error) => {
                eprintln!("[aprism] rolled-back bundle {version} failed to start: {error}; falling back");
                bundle_store::clear_active(&data_dir);
            }
        }
    }

    let script_path = data_dir.join("local-server.mjs");
    std::fs::write(&script_path, EMBEDDED_SCRIPT)
        .map_err(|error| format!("write local-server.mjs failed: {error}"))?;
    restrict_permissions(&script_path, 0o600);
    launch_node(app, &data_dir, &script_path, &embedded_version, shell_version)
}

/// 用内嵌 Node 运行 `script`，等它报告端口并通过健康检查。
#[cfg(target_os = "android")]
fn launch_node(
    app: &tauri::AppHandle,
    data_dir: &std::path::Path,
    script_path: &std::path::Path,
    bundle_version: &str,
    shell_version: &str,
) -> Result<u16, String> {
    use std::process::{Command, Stdio};
    use std::sync::mpsc;
    use std::time::Duration;
    use tauri::Manager;

    let state = app.state::<LocalServerState>();
    let native_dir =
        android_native_lib_dir().ok_or_else(|| "nativeLibraryDir unavailable".to_string())?;
    let node_exe = format!("{native_dir}/libnode.so");
    if !std::path::Path::new(&node_exe).exists() {
        return Err(format!(
            "找不到内嵌 Node：{node_exe}\n当前 APK 可能没有打进该 ABI 的 libnode.so（手机请安装 app-arm64-debug.apk）"
        ));
    }

    // Android 的 linker 默认搜索路径不包含应用的 nativeLibraryDir：直接执行
    // libnode.so 时它的 DT_NEEDED（libc++_shared.so）会找不到并以非零码退出，
    // 表现为一直等不到 READY。显式把 nativeLibraryDir 加进子进程的库搜索路径。
    let inherited_library_path = std::env::var("LD_LIBRARY_PATH").unwrap_or_default();
    let library_path = if inherited_library_path.is_empty() {
        native_dir.clone()
    } else {
        format!("{native_dir}:{inherited_library_path}")
    };
    let libcxx_present = std::path::Path::new(&format!("{native_dir}/libc++_shared.so")).exists();
    // Android 没有 /tmp：把 TMPDIR/HOME 指到应用数据目录，避免 Node/SQLite 写临时文件失败。
    let tmp_dir = data_dir.join("tmp");
    if std::fs::create_dir_all(&tmp_dir).is_ok() {
        restrict_permissions(&tmp_dir, 0o700);
    }

    let token = random_token();
    let log_path = data_dir.join("backend.log");

    let mut child = Command::new(&node_exe)
        .arg(script_path)
        .current_dir(data_dir)
        .env("AP_PORT", PORT_START.to_string())
        .env("AP_DATA_DIR", data_dir)
        .env("AP_BUNDLE_VERSION", bundle_version)
        .env("AP_SHELL_VERSION", shell_version)
        .env("AP_AUTH_TOKEN", &token)
        .env("LD_LIBRARY_PATH", &library_path)
        .env("HOME", data_dir)
        .env("TMPDIR", &tmp_dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| {
            format!(
                "spawn {node_exe} failed: {error}\nLD_LIBRARY_PATH={library_path}；libc++_shared.so 存在={libcxx_present}"
            )
        })?;

    let pid = child.id();
    let (ready_tx, ready_rx) = mpsc::channel::<u16>();
    spawn_log_reader(child.stdout.take(), &log_path, Some(ready_tx));
    spawn_log_reader(child.stderr.take(), &log_path, None);

    // 端口来自 Node 真正 bind 成功的监听套接字，而不是先探测再释放。
    let port = match ready_rx.recv_timeout(Duration::from_secs(20)) {
        Ok(port) => port,
        Err(_) => {
            let _ = child.kill();
            let _ = child.wait();
            return Err(with_backend_log(
                "local backend did not report a READY port",
                &log_path,
            ));
        }
    };

    let mut handle = LocalServerHandle {
        port,
        token: token.clone(),
        child,
    };

    if let Err(error) = wait_for_health(port, &token, pid) {
        handle.stop();
        return Err(with_backend_log(error, &log_path));
    }

    let mut guard = state
        .inner
        .lock()
        .map_err(|_| "local server state poisoned".to_string())?;
    *guard = Some(handle);
    Ok(port)
}

/// 启动失败时把 backend.log 尾部和错误一起返回，前端可以展开查看/复制。
#[cfg(target_os = "android")]
fn with_backend_log(message: impl Into<String>, log_path: &std::path::Path) -> String {
    format!(
        "{}\n--- backend.log（末尾 4KB）---\n{}",
        message.into(),
        read_log_tail(log_path, 4096)
    )
}

/// 读取日志文件最后 `max_bytes` 字节；文件不存在/读取失败时返回可读说明。
#[cfg(target_os = "android")]
fn read_log_tail(path: &std::path::Path, max_bytes: u64) -> String {
    use std::io::{Read, Seek, SeekFrom};

    let Ok(metadata) = std::fs::metadata(path) else {
        return "（backend.log 不存在）".to_string();
    };
    let Ok(mut file) = std::fs::File::open(path) else {
        return "（backend.log 打不开）".to_string();
    };
    let start = metadata.len().saturating_sub(max_bytes);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return "（backend.log 读取失败）".to_string();
    }
    let mut buffer = Vec::new();
    let _ = file.take(max_bytes).read_to_end(&mut buffer);
    let text = String::from_utf8_lossy(&buffer).into_owned();
    if start > 0 {
        format!("…（已截断，仅显示最后 {max_bytes} 字节）\n{text}")
    } else {
        text
    }
}

/// 把子进程输出追加到 `backend.log`，并从 stdout 里识别 `READY <port>`。
#[cfg(target_os = "android")]
fn spawn_log_reader<R: std::io::Read + Send + 'static>(
    reader: Option<R>,
    log_path: &std::path::Path,
    ready_tx: Option<std::sync::mpsc::Sender<u16>>,
) {
    use std::io::{BufRead, BufReader, Write};

    let Some(reader) = reader else {
        return;
    };
    let path = log_path.to_path_buf();
    std::thread::spawn(move || {
        let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        else {
            return;
        };
        let mut reported = false;
        for line in BufReader::new(reader).lines().map_while(Result::ok) {
            let _ = writeln!(file, "{line}");
            let _ = file.flush();
            if reported {
                continue;
            }
            if let Some(tx) = ready_tx.as_ref() {
                if let Some(rest) = line.strip_prefix("READY ") {
                    if let Ok(port) = rest.trim().parse::<u16>() {
                        let _ = tx.send(port);
                        reported = true;
                    }
                }
            }
        }
    });
}

/// 最多等 15 秒；失败时由调用方 kill 子进程。
#[cfg(target_os = "android")]
fn wait_for_health(port: u16, token: &str, pid: u32) -> Result<(), String> {
    use std::time::{Duration, Instant};

    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if check_health(port, token, pid) {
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

/// 校验状态码与响应体：必须是本地服务且 pid 与子进程一致，防止被同机进程顶替。
#[cfg(target_os = "android")]
fn check_health(port: u16, token: &str, pid: u32) -> bool {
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
        "GET /health/live HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }

    let mut buffer = Vec::new();
    let mut chunk = [0u8; 512];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                buffer.extend_from_slice(&chunk[..count]);
                if buffer.len() > 8192 {
                    break;
                }
            }
            Err(_) => break,
        }
    }
    if buffer.is_empty() {
        return false;
    }

    let response = String::from_utf8_lossy(&buffer);
    let status_ok = response.starts_with("HTTP/1.1 200") || response.starts_with("HTTP/1.0 200");
    let pid_marker = format!("\"pid\":{pid}");
    status_ok && response.contains("\"runtime\":\"local\"") && response.contains(&pid_marker)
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
