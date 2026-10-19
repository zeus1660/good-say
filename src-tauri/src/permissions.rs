//! macOS 辅助功能（Accessibility）与输入监控（Input Monitoring）权限检查
//!
//! 背景：
//! - 全局键盘监听（keyhook 的 CGEventTap）需要「输入监控」权限；
//!   向其他应用模拟 ⌘V 粘贴（enigo / CGEventPost）需要「辅助功能」权限。
//! - TCC 按应用签名身份记忆授权：ad-hoc 签名的应用每次构建指纹都不同，
//!   旧版本的授权对新版本无效，残留条目还会让系统设置里的开关"看起来已打开"。
//! - 权限状态只做静默检查；系统授权只由用户在系统设置或明确点击授权操作时变更。
//!
//! 注意：两个权限是独立的，需要分别授权！
//!
//! 输入监控权限的检查由 keyhook 插件处理（通过尝试创建 CGEventTap），
//! 本模块只负责辅助功能权限检查和用户主动触发的输入监控重置。
//!
//! 签名检测：
//! - ad-hoc 签名的应用每次构建签名都会变化
//! - 签名变化可能影响旧授权状态；应用记录变化并提示用户检查系统设置
//! - 应用启动或权限检查时不自动重置系统授权

use std::fs;
use std::path::PathBuf;

/// 获取应用配置目录（用于存储签名文件）
fn get_signature_file_path() -> Option<PathBuf> {
    // 使用应用数据目录
    let home = std::env::var("HOME").ok()?;
    let config_dir = PathBuf::from(home)
        .join("Library")
        .join("Application Support")
        .join("GoodSay");

    // 确保目录存在
    if !config_dir.exists() {
        fs::create_dir_all(&config_dir).ok()?;
    }

    Some(config_dir.join("app_signature.txt"))
}

/// 获取当前应用的签名标识（CDHash）
/// 使用 codesign 命令获取签名信息
#[cfg(target_os = "macos")]
fn get_current_signature() -> Option<String> {
    // 获取当前应用的路径
    let app_path = std::env::current_exe().ok()?;

    // 获取 .app 包路径（从 MacOS/GoodSay 回退到 .app）
    let app_bundle_path = app_path
        .ancestors()
        .find(|p| p.extension().map(|e| e == "app").unwrap_or(false))?
        .to_path_buf();

    log::info!("[Signature] Checking signature for: {:?}", app_bundle_path);

    // 执行 codesign 命令获取签名信息
    let output = std::process::Command::new("/usr/bin/codesign")
        .args(["-dv", &app_bundle_path.to_string_lossy()])
        .output()
        .ok()?;

    // 解析输出，提取 CDHash 或 Identifier
    let output_str = String::from_utf8_lossy(&output.stderr);
    log::info!("[Signature] codesign output:\n{}", output_str);

    // 尝试提取 CDHash（更精确的签名标识）
    for line in output_str.lines() {
        if line.starts_with("CDHash=") {
            log::info!("[Signature] Found CDHash: {}", line);
            return Some(line.to_string());
        }
    }

    // 如果没有 CDHash，尝试提取 Identifier
    for line in output_str.lines() {
        if line.starts_with("Identifier=") {
            log::info!("[Signature] No CDHash found, using Identifier: {}", line);
            return Some(line.to_string());
        }
    }

    log::warn!("[Signature] No CDHash or Identifier found in codesign output");
    None
}

/// 非 macOS 平台没有签名检测
#[cfg(not(target_os = "macos"))]
fn get_current_signature() -> Option<String> {
    None
}

/// 读取存储的签名
fn get_stored_signature() -> Option<String> {
    let path = get_signature_file_path()?;
    let signature = fs::read_to_string(&path).ok();
    if let Some(ref sig) = signature {
        log::info!("[Signature] Stored signature from {:?}: {}", path, sig);
    } else {
        log::info!("[Signature] No stored signature found at {:?}", path);
    }
    signature
}

/// 保存当前签名
fn save_signature(signature: &str) -> Option<()> {
    let path = get_signature_file_path()?;
    fs::write(path, signature).ok()
}

/// 记录签名变化并提示用户检查权限；不改动系统授权。
#[cfg(target_os = "macos")]
fn note_permissions_may_need_review() {
    let identifier = get_app_identifier();
    log::warn!("[Signature] Permissions for {} were left unchanged; review them in System Settings if needed", identifier);
}

/// 获取应用标识符用于权限诊断日志。
/// 从 Info.plist 读取真实的 Bundle Identifier。
#[cfg(target_os = "macos")]
fn get_app_identifier() -> String {
    // 获取当前应用的路径
    if let Some(app_path) = std::env::current_exe().ok().and_then(|p| {
        p.ancestors()
            .find(|p| p.extension().map(|e| e == "app").unwrap_or(false))
            .map(|p| p.to_path_buf())
    }) {
        // 从 Info.plist 读取 CFBundleIdentifier
        let info_plist_path = app_path.join("Contents").join("Info.plist");
        log::info!(
            "[Signature] Looking for Info.plist at: {:?}",
            info_plist_path
        );

        if info_plist_path.exists() {
            // 使用 plutil 命令解析 plist
            if let Ok(output) = std::process::Command::new("/usr/bin/plutil")
                .args([
                    "-extract",
                    "CFBundleIdentifier",
                    "raw",
                    &info_plist_path.to_string_lossy(),
                ])
                .output()
            {
                let bundle_id = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !bundle_id.is_empty() {
                    log::info!("[Signature] Bundle ID from Info.plist: {}", bundle_id);
                    return bundle_id;
                }
            }
        }

        // 如果读取失败，从 .app 路径提取应用名称作为后备
        if let Some(name) = app_path.file_stem() {
            let fallback_id = format!("com.{}", name.to_string_lossy());
            log::info!(
                "[Signature] Using fallback Bundle ID from app name: {}",
                fallback_id
            );
            return fallback_id;
        }
    }

    // 默认使用 com.miaohua.desktop（与 tauri.conf.json 保持一致）
    log::info!("[Signature] Using default Bundle ID: com.miaohua.desktop");
    "com.miaohua.desktop".to_string()
}

/// 检查签名是否变化；变化时提示用户检查权限，但不自动清理系统授权。
/// 返回 true 表示签名变化。
/// 返回 false 表示签名未变化
#[cfg(target_os = "macos")]
pub fn check_signature_changed() -> bool {
    // 获取当前签名
    let current_sig = match get_current_signature() {
        Some(sig) => sig,
        None => {
            // 获取签名失败时不触碰系统授权。
            log::warn!("[Signature] Failed to get current signature, skip permission changes");
            return false;
        }
    };

    // 读取存储的签名
    let stored_sig = get_stored_signature();

    // 判断是否变化
    let changed = match &stored_sig {
        Some(stored) => {
            // 有历史签名，对比是否变化
            log::info!(
                "[Signature] Comparing signatures:\n  Stored: {}\n  Current: {}",
                stored,
                current_sig
            );
            stored != &current_sig
        }
        None => {
            // 无历史签名（新安装），只记录当前签名，不清理系统授权。
            log::info!("[Signature] No stored signature, recording current signature");
            true
        }
    };

    if changed {
        log::info!(
            "[Signature] Signature changed: {} -> {}",
            stored_sig.as_deref().unwrap_or("(none)"),
            current_sig
        );

        // 签名变化可能需要用户检查权限，但不能静默修改系统授权。
        note_permissions_may_need_review();

        // 保存当前签名
        if save_signature(&current_sig).is_none() {
            log::error!("[Signature] Failed to save signature");
        }

        true
    } else {
        log::info!("[Signature] Signature unchanged: {}", current_sig);

        false
    }
}

/// 非 macOS 平台签名永远不会变化
#[cfg(not(target_os = "macos"))]
pub fn check_signature_changed() -> bool {
    false
}

/// 静默检查当前进程是否被信任为辅助功能（Accessibility）客户端。
/// `prompt` 为 true 时，未授权会弹出系统引导窗，并把当前二进制注册进
/// 系统设置 → 隐私与安全性 → 辅助功能 列表（开关关闭状态）。
#[cfg(target_os = "macos")]
pub fn ax_is_trusted(prompt: bool) -> bool {
    use core_foundation::base::TCFType;
    use core_foundation::boolean::CFBoolean;
    use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
    use core_foundation::string::{CFString, CFStringRef};

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> bool;
        static kAXTrustedCheckOptionPrompt: CFStringRef;
    }

    let key = unsafe { CFString::wrap_under_create_rule(kAXTrustedCheckOptionPrompt) };
    let value = if prompt {
        CFBoolean::true_value()
    } else {
        CFBoolean::false_value()
    };
    let options = CFDictionary::from_CFType_pairs(&[(key, value)]);
    let result = unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) };
    log::info!(
        "[Permissions] ax_is_trusted(prompt={}) returned: {}",
        prompt,
        result
    );
    result
}

/// 通过官方 tccutil 清理指定服务的授权条目（无需管理员权限）。
/// 仅供用户明确触发的重置操作使用，不可用于启动或静默权限检查。
#[cfg(target_os = "macos")]
pub fn reset_tcc_service(service: &str, identifier: &str) {
    match std::process::Command::new("/usr/bin/tccutil")
        .args(["reset", service, identifier])
        .status()
    {
        Ok(status) => log::info!(
            "[Permissions] tccutil reset {} {} -> {}",
            service,
            identifier,
            if status.success() { "ok" } else { "failed" }
        ),
        Err(e) => log::error!("[Permissions] Failed to run tccutil: {}", e),
    }
}

/// 请求辅助功能权限（用户点击"去授权"时调用）。
/// 不重置授权条目，只在用户主动操作时触发系统提示。
/// 返回调用时刻的授权状态。
#[cfg(target_os = "macos")]
pub fn request_accessibility(_identifier: &str) -> bool {
    log::info!("[Permissions] request_accessibility called, triggering system prompt");
    // 只触发系统提示，不重置授权条目。
    let result = ax_is_trusted(true);
    log::info!("[Permissions] ax_is_trusted(true) returned: {}", result);
    let final_status = ax_is_trusted(false);
    log::info!("[Permissions] Final accessibility status: {}", final_status);
    final_status
}

/// 重置输入监控权限条目（用户点击 keyhook 横幅"去授权"时调用）。
/// 重置后需要调用 keyhook 的 startListen 来触发授权引导。
/// 注意：调用此函数前应先确认辅助功能权限已授权。
#[cfg(target_os = "macos")]
pub fn reset_input_monitoring(identifier: &str) {
    // 先检查辅助功能权限
    if !ax_is_trusted(false) {
        log::warn!("[Permissions] Accessibility not granted, cannot reset input monitoring");
        return;
    }

    reset_tcc_service("ListenEvent", identifier);
}

/// 非 macOS 平台没有 TCC 权限体系，恒为已授权
#[cfg(not(target_os = "macos"))]
pub fn ax_is_trusted(_prompt: bool) -> bool {
    true
}

/// 非 macOS 平台无需授权动作
#[cfg(not(target_os = "macos"))]
pub fn request_accessibility(_identifier: &str) -> bool {
    true
}

/// 非 macOS 平台无需重置
#[cfg(not(target_os = "macos"))]
pub fn reset_input_monitoring(_identifier: &str) {}

/// 非 macOS 平台无需重置
#[cfg(not(target_os = "macos"))]
pub fn reset_tcc_service(_service: &str, _identifier: &str) {}
