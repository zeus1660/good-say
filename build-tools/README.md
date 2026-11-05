# Windows x64 构建基线

在 Windows x64 开发机上，从客户端仓库根目录运行。`setup.ps1` 检查 MSVC、Rust、CMake 和 Vulkan SDK；CI 使用 Windows CPU 基线，Windows 本机另测默认 Vulkan 构建。

```text
npm ci
npm run baseline -- check --cpu
npm run baseline -- release --cpu
npm run baseline -- check
npm run baseline -- release
npm run baseline -- bundle
```

- `check`：共用 UI、前端类型和产物、Cargo 锁定依赖检查。
- `release`：Tauri Release 完整编译与链接，不生成安装包。
- `bundle`：Windows NSIS 基线包；关闭应用和更新包签名，仅用于验证，不能作为正式发布包。
- Windows 默认构建保留现有 Vulkan 功能，需要 Vulkan SDK（含 glslc 和 SPIRV-Headers）、MSVC C++ 工具链等现有依赖。
- `--cpu` 只在该次进程关闭原生库 Vulkan 构建；当前 `setup.ps1` 仍检查 Vulkan SDK。CPU 通过不能视为默认 Vulkan 路线通过，也不代表 GPU 已验证。
- Node / Rust / CMake / MSVC / WebView2 和所需原生库应先由 CI 环境配置；本脚本不自动安装工具，不读签名私钥，不上传源码或产物。
- 结果写入忽略目录 `build-reports/<时间>-<平台>-<模式>/`：`report.json` 和各步骤日志。失败返回非零退出码，后续步骤停止。
- Windows 构建显式指定 `x86_64-pc-windows-msvc`。`build.rs` 收集 transcribe 动态库；随后 `copy-dlls.cjs` 从本次 Cargo 产物目录补充 DirectML，并从 Visual Studio 的 `VCToolsRedistDir` 补充 MSVC 运行库。所有 DLL 检查通过后才运行 NSIS 打包。Cargo 产物目录由 metadata 解析，支持 `CARGO_TARGET_DIR`。
