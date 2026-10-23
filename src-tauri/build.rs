fn main() {
    // 为最终二进制添加 Swift 运行时 rpath：screencapturekit 依赖
    // @rpath/libswift_Concurrency.dylib，但其 build.rs 的 rustc-link-arg
    // 不会传递到根包产物，需在此处显式指定。
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").expect("Cargo target OS");
    if target_os == "macos" {
        println!("cargo:rustc-link-arg=-Wl,-rpath,/usr/lib/swift");
    }

    // Stage transcribe-cpp's shared runtime libraries for the installer
    stage_transcribe_runtime_libs(&target_os);

    tauri_build::build()
}

/// Stage transcribe-cpp's shared runtime libraries into `transcribe-libs/` so the
/// installer can ship them next to the executable.
///
/// Source dirs arrive as `DEP_TRANSCRIBE_CPP_*`: the sys crate emits its install
/// dirs and the wrapper forwards them one hop to us.
fn stage_transcribe_runtime_libs(target_os: &str) {
    use std::collections::BTreeSet;
    use std::path::PathBuf;

    println!("cargo:rerun-if-env-changed=DEP_TRANSCRIBE_CPP_RUNTIME_DIR");
    println!("cargo:rerun-if-env-changed=DEP_TRANSCRIBE_CPP_MODULE_DIR");

    // Present only in a shared posture. A static build has nothing to ship.
    let Some(runtime_dir) = std::env::var_os("DEP_TRANSCRIBE_CPP_RUNTIME_DIR") else {
        // The current Windows x64 dependency enables dynamic-backends/shared.
        // Packaging without its runtime metadata would produce a broken installer.
        if target_os == "windows"
            && std::env::var("CARGO_CFG_TARGET_ARCH").as_deref() == Ok("x86_64")
        {
            panic!("Windows dynamic backends require DEP_TRANSCRIBE_CPP_RUNTIME_DIR");
        }
        return;
    };

    // Collect both RUNTIME_DIR and MODULE_DIR (may be the same directory)
    let mut dirs = BTreeSet::new();
    dirs.insert(PathBuf::from(runtime_dir));
    if let Some(module_dir) = std::env::var_os("DEP_TRANSCRIBE_CPP_MODULE_DIR") {
        dirs.insert(PathBuf::from(module_dir));
    }

    let dest = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("transcribe-libs");
    // Recreate clean so renamed/dropped modules don't linger
    let _ = std::fs::remove_dir_all(&dest);
    std::fs::create_dir_all(&dest).expect("create transcribe-libs staging dir");

    let mut copied = 0usize;
    for dir in &dirs {
        // NOTE: 不监听 DLL 输出目录的变化，避免编译循环
        // DLL 文件是编译产物，变化不应触发重新编译
        for entry in std::fs::read_dir(dir)
            .unwrap_or_else(|e| panic!("read {}: {e}", dir.display()))
            .flatten()
        {
            let src = entry.path();
            let name = src.file_name().and_then(|s| s.to_str()).unwrap_or("");
            // Only ship libraries for the target OS, never stale host binaries.
            let is_lib = match target_os {
                "windows" => name.to_ascii_lowercase().ends_with(".dll"),
                "macos" => name.ends_with(".dylib"),
                _ => name.ends_with(".so") || name.contains(".so."),
            };
            if is_lib {
                std::fs::copy(&src, dest.join(name))
                    .unwrap_or_else(|e| panic!("copy {}: {e}", src.display()));
                copied += 1;
            }
        }
    }
    if target_os == "windows" {
        for required in ["transcribe.dll", "ggml.dll", "ggml-base.dll"] {
            assert!(
                dest.join(required).is_file(),
                "Missing required Windows runtime: {required}"
            );
        }
        let has_cpu = std::fs::read_dir(&dest)
            .expect("read staged runtime")
            .flatten()
            .any(|entry| {
                let name = entry.file_name().to_string_lossy().to_ascii_lowercase();
                name.starts_with("ggml-cpu") && name.ends_with(".dll")
            });
        assert!(
            has_cpu,
            "Missing Windows CPU backend; refusing an unusable bundle"
        );
    }
    if copied == 0 {
        println!("cargo:warning=no transcribe-cpp runtime libraries found under {dirs:?}");
    } else {
        println!("cargo:warning=Staged {copied} transcribe-cpp runtime library file(s)");
    }
}
