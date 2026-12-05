// 安卓/桌面入口统一走 lib.rs，方便三端共用同一套窗口与插件配置。
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    apertureprism_lib::run();
}
