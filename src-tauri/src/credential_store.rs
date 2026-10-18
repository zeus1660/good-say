//! Platform credential storage for API keys and activation tokens.

const SERVICE: &str = "com.miaohua.desktop";

#[cfg(target_os = "macos")]
pub fn set(account: &str, secret: &str) -> Result<(), String> {
    security_framework::passwords::set_generic_password(SERVICE, account, secret.as_bytes())
        .map_err(|e| format!("写入 macOS 钥匙串失败: {e}"))
}

#[cfg(target_os = "macos")]
pub fn get(account: &str) -> Result<Option<String>, String> {
    match security_framework::passwords::get_generic_password(SERVICE, account) {
        Ok(bytes) => String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "钥匙串中的凭证不是有效 UTF-8".to_string()),
        Err(error) if error.code() == -25300 => Ok(None),
        Err(error) => Err(format!("读取 macOS 钥匙串失败: {error}")),
    }
}

#[cfg(target_os = "macos")]
pub fn delete(account: &str) -> Result<(), String> {
    match security_framework::passwords::delete_generic_password(SERVICE, account) {
        Ok(()) => Ok(()),
        Err(error) if error.code() == -25300 => Ok(()),
        Err(error) => Err(format!("删除 macOS 钥匙串凭证失败: {error}")),
    }
}

#[cfg(windows)]
mod windows_store {
    use std::ffi::c_void;
    use std::ptr;
    use std::slice;
    use windows::core::PCWSTR;
    use windows::Win32::Security::Credentials::{
        CredDeleteW, CredFree, CredReadW, CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE,
        CRED_TYPE_GENERIC,
    };

    fn target(account: &str) -> Vec<u16> {
        format!("{}/{}", super::SERVICE, account)
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect()
    }

    fn missing(error: &windows::core::Error) -> bool {
        error.code().0 == 0x80070490u32 as i32
    }

    pub fn set(account: &str, secret: &str) -> Result<(), String> {
        let target = target(account);
        let mut bytes = secret.as_bytes().to_vec();
        if bytes.len() > 2560 {
            return Err("Windows Credential Manager 凭证长度超过系统上限".into());
        }
        let mut entry = CREDENTIALW::default();
        entry.Type = CRED_TYPE_GENERIC;
        entry.TargetName = windows::core::PWSTR(target.as_ptr() as *mut u16);
        entry.CredentialBlobSize = bytes.len() as u32;
        entry.CredentialBlob = bytes.as_mut_ptr();
        entry.Persist = CRED_PERSIST_LOCAL_MACHINE;
        unsafe { CredWriteW(&entry, 0) }
            .map_err(|e| format!("写入 Windows Credential Manager 失败: {e}"))
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        let target = target(account);
        let mut entry: *mut CREDENTIALW = ptr::null_mut();
        if let Err(error) =
            unsafe { CredReadW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0, &mut entry) }
        {
            return if missing(&error) {
                Ok(None)
            } else {
                Err(format!("读取 Windows Credential Manager 失败: {error}"))
            };
        }
        let bytes = unsafe {
            let credential = &*entry;
            slice::from_raw_parts(
                credential.CredentialBlob,
                credential.CredentialBlobSize as usize,
            )
            .to_vec()
        };
        unsafe { CredFree(entry as *const c_void) };
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| "Credential Manager 中的凭证不是有效 UTF-8".to_string())
    }

    pub fn delete(account: &str) -> Result<(), String> {
        let target = target(account);
        match unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, 0) } {
            Ok(()) => Ok(()),
            Err(error) if missing(&error) => Ok(()),
            Err(error) => Err(format!("删除 Windows Credential Manager 凭证失败: {error}")),
        }
    }
}

#[cfg(windows)]
pub use windows_store::{delete, get, set};

#[cfg(target_os = "linux")]
mod linux_store {
    use std::io::Write;
    use std::process::{Command, Stdio};

    pub fn set(account: &str, secret: &str) -> Result<(), String> {
        let mut child = Command::new("secret-tool")
            .args([
                "store",
                "--label=GoodSay credential",
                "--attribute=service",
                super::SERVICE,
                "--attribute=account",
                account,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动 Secret Service 客户端: {e}"))?;
        child
            .stdin
            .take()
            .ok_or_else(|| "无法连接 Secret Service 输入".to_string())?
            .write_all(secret.as_bytes())
            .map_err(|e| format!("写入 Secret Service 失败: {e}"))?;
        let status = child
            .wait()
            .map_err(|e| format!("等待 Secret Service 失败: {e}"))?;
        if !status.success() {
            return Err("系统 Secret Service 拒绝保存凭证".into());
        }
        Ok(())
    }

    pub fn get(account: &str) -> Result<Option<String>, String> {
        let output = match Command::new("secret-tool")
            .args(["lookup", "service", super::SERVICE, "account", account])
            .stderr(Stdio::null())
            .output()
        {
            Ok(output) => output,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(format!("无法读取 Secret Service: {error}")),
        };
        if !output.status.success() {
            return Ok(None);
        }
        let value = String::from_utf8(output.stdout)
            .map_err(|_| "Secret Service 中的凭证不是有效 UTF-8".to_string())?;
        Ok(Some(value.trim_end_matches(['\r', '\n']).to_string()))
    }

    pub fn delete(account: &str) -> Result<(), String> {
        let existing = get(account)?;
        if existing.is_none() {
            return Ok(());
        }
        let status = Command::new("secret-tool")
            .args(["clear", "service", super::SERVICE, "account", account])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map_err(|e| format!("无法删除 Secret Service 凭证: {e}"))?;
        if !status.success() {
            return Err("系统 Secret Service 拒绝删除凭证".into());
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
pub use linux_store::{delete, get, set};

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn set(_account: &str, _secret: &str) -> Result<(), String> {
    Err("此平台没有配置系统凭证库，拒绝将凭证写入普通文件".into())
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn get(_account: &str) -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
pub fn delete(_account: &str) -> Result<(), String> {
    Ok(())
}
