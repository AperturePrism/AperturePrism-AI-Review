//! WebView 真实被系统栏遮挡的安全区（单位：dp，等价 CSS px）。
//!
//! 背景：APP 壳里 WebView 是边到边（edge-to-edge）绘制的，内容会伸到状态栏 /
//! 三键导航栏 / 手势条下面；而 `env(safe-area-inset-*)` 在多数 Android WebView
//! 上恒为 0，CSS 拿不到真实高度，底部内容就会被系统导航栏压住点不了。
//!
//! 这里直接通过 JNI 读 Activity 的 WindowInsets，并且只对「内容确实和系统栏
//! 重叠」的那条边返回非零值：有些设备/系统版本上系统已经替窗口避让了状态栏，
//! 这时返回 0，避免顶层再垫一次造成重复留白。
//!
//! 返回顺序固定为 `[top, right, bottom, left]`，前端写进 `--safe-*` CSS 变量。

/// 读取当前窗口四边的安全区（dp）。桌面端没有边到边窗口，恒为 0。
#[cfg(not(target_os = "android"))]
pub fn window_insets() -> [f32; 4] {
    [0.0, 0.0, 0.0, 0.0]
}

#[cfg(target_os = "android")]
pub fn window_insets() -> [f32; 4] {
    android::window_insets().unwrap_or([0.0, 0.0, 0.0, 0.0])
}

#[cfg(target_os = "android")]
mod android {
    use jni::objects::{JObject, JValue};
    use jni::sys::jobject;
    use jni::JavaVM;

    /// android.R.id.content
    const CONTENT_ID: i32 = 0x0102_0002;
    /// WindowInsets.Type：statusBars(1) | navigationBars(2) | captionBar(4) | displayCutout(128)
    const SYSTEM_BAR_TYPES: i32 = 1 | 2 | 4 | 128;

    fn call_int_method(
        env: &mut jni::JNIEnv<'_>,
        obj: &JObject<'_>,
        name: &str,
    ) -> Option<i32> {
        match env.call_method(obj, name, "()I", &[]) {
            Ok(value) => value.i().ok(),
            Err(_) => {
                let _ = env.exception_clear();
                None
            }
        }
    }

    fn call_object_method<'local>(
        env: &mut jni::JNIEnv<'local>,
        obj: &JObject<'local>,
        name: &str,
        sig: &str,
    ) -> Option<JObject<'local>> {
        match env.call_method(obj, name, sig, &[]) {
            Ok(value) => value.l().ok(),
            Err(_) => {
                let _ = env.exception_clear();
                None
            }
        }
    }

    fn int_field(env: &mut jni::JNIEnv<'_>, obj: &JObject<'_>, name: &str) -> i32 {
        env.get_field(obj, name, "I")
            .ok()
            .and_then(|value| value.i().ok())
            .unwrap_or(0)
    }

    /// View.getLocationOnScreen([I)V：拿 View 在屏幕坐标系里的左上角（px）。
    fn location_on_screen(
        env: &mut jni::JNIEnv<'_>,
        view: &JObject<'_>,
    ) -> Option<(i32, i32)> {
        let loc = env.new_int_array(2).ok()?;
        // 用同一个 local ref 造一个 JObject 视图传给 JNI；jni 0.21 的 JObject
        // 析构不会删 local ref，这里只借用，不重复释放。
        let loc_obj = unsafe { JObject::from_raw(loc.as_raw() as jobject) };
        let call = env.call_method(
            view,
            "getLocationOnScreen",
            "([I)V",
            &[JValue::from(&loc_obj)],
        );
        if call.is_err() {
            let _ = env.exception_clear();
            return None;
        }
        let mut buf = [0i32; 2];
        if env.get_int_array_region(&loc, 0, &mut buf).is_err() {
            let _ = env.exception_clear();
            return None;
        }
        Some((buf[0], buf[1]))
    }

    pub fn window_insets() -> Option<[f32; 4]> {
        let ctx = ndk_context::android_context();
        let vm = unsafe { JavaVM::from_raw(ctx.vm().cast()) }.ok()?;
        let mut env = vm.attach_current_thread().ok()?;
        let activity = unsafe { JObject::from_raw(ctx.context().cast()) };

        let window = call_object_method(&mut env, &activity, "getWindow", "()Landroid/view/Window;")?;
        if window.is_null() {
            return None;
        }
        let decor = call_object_method(&mut env, &window, "getDecorView", "()Landroid/view/View;")?;
        if decor.is_null() {
            return None;
        }
        let insets =
            call_object_method(&mut env, &decor, "getRootWindowInsets", "()Landroid/view/WindowInsets;")?;
        if insets.is_null() {
            // 首次布局完成前可能取不到；前端会在 resize / 回到前台时重试。
            return None;
        }

        // 系统栏高度：老接口（API 20+，已废弃但各版本都在）+ 新接口（API 30+）取每边较大值。
        let mut top = call_int_method(&mut env, &insets, "getSystemWindowInsetTop").unwrap_or(0);
        let mut bottom = call_int_method(&mut env, &insets, "getSystemWindowInsetBottom").unwrap_or(0);
        let mut left = call_int_method(&mut env, &insets, "getSystemWindowInsetLeft").unwrap_or(0);
        let mut right = call_int_method(&mut env, &insets, "getSystemWindowInsetRight").unwrap_or(0);
        match env.call_method(
            &insets,
            "getInsets",
            "(I)Landroid/graphics/Insets;",
            &[JValue::Int(SYSTEM_BAR_TYPES)],
        ) {
            Ok(value) => {
                if let Ok(obj) = value.l() {
                    if !obj.is_null() {
                        top = top.max(int_field(&mut env, &obj, "top"));
                        bottom = bottom.max(int_field(&mut env, &obj, "bottom"));
                        left = left.max(int_field(&mut env, &obj, "left"));
                        right = right.max(int_field(&mut env, &obj, "right"));
                    }
                }
            }
            Err(_) => {
                // API < 30 没有 getInsets(int)：清掉挂起的异常后继续用老接口结果。
                let _ = env.exception_clear();
            }
        }

        if top <= 0 && bottom <= 0 && left <= 0 && right <= 0 {
            return Some([0.0, 0.0, 0.0, 0.0]);
        }

        // 判断 WebView 实际绘制区域是否覆盖到系统栏下面（而不是系统已经替窗口避让）。
        let content = match env.call_method(
            &activity,
            "findViewById",
            "(I)Landroid/view/View;",
            &[JValue::Int(CONTENT_ID)],
        ) {
            Ok(value) => value.l().ok()?,
            Err(_) => {
                let _ = env.exception_clear();
                return None;
            }
        };
        if content.is_null() {
            return None;
        }
        let (content_x, content_y) = location_on_screen(&mut env, &content)?;
        let content_w = call_int_method(&mut env, &content, "getWidth")?;
        let content_h = call_int_method(&mut env, &content, "getHeight")?;
        let (decor_x, decor_y) = location_on_screen(&mut env, &decor)?;
        let decor_w = call_int_method(&mut env, &decor, "getWidth")?;
        let decor_h = call_int_method(&mut env, &decor, "getHeight")?;

        // 系统栏贴在屏幕边缘：状态栏在屏幕顶部、导航栏在屏幕底部（或侧边）。
        // 窗口底部/右侧用 decor 自身位置推算（兼容窗口整体下移、分屏等情形）。
        let screen_bottom = decor_y + decor_h;
        let screen_right = decor_x + decor_w;

        let overlap_top = top > 0 && content_y < top;
        let overlap_bottom = bottom > 0 && content_y + content_h > screen_bottom - bottom;
        let overlap_left = left > 0 && content_x < left;
        let overlap_right = right > 0 && content_x + content_w > screen_right - right;

        // px → dp（CSS px）。WebView 的 CSS 像素与 Android dp 一一对应。
        let density = call_object_method(
            &mut env,
            &activity,
            "getResources",
            "()Landroid/content/res/Resources;",
        )
        .and_then(|res| {
            call_object_method(
                &mut env,
                &res,
                "getDisplayMetrics",
                "()Landroid/content/res/DisplayMetrics;",
            )
        })
        .and_then(|dm| env.get_field(&dm, "density", "F").ok())
        .and_then(|value| value.f().ok())
        .unwrap_or(0.0);
        let to_dp = |px: i32| -> f32 {
            if px <= 0 || density <= 0.0 {
                0.0
            } else {
                ((px as f32 / density) * 10.0).round() / 10.0
            }
        };

        Some([
            if overlap_top { to_dp(top) } else { 0.0 },
            if overlap_right { to_dp(right) } else { 0.0 },
            if overlap_bottom { to_dp(bottom) } else { 0.0 },
            if overlap_left { to_dp(left) } else { 0.0 },
        ])
    }
}