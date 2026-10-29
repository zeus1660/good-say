# 双平台构建基线

当前执行策略：先推进 Mac，Windows CI 与实际编译暂缓；下文保留未来接入方式。Mac 声音评测见 [mac-tts.md](mac-tts.md)。

在原生 Mac / Windows x64 构建机上运行；所有命令从客户端仓库根目录执行。

```text
npm ci
npm run baseline -- check
npm run baseline -- release
npm run baseline -- bundle
```

- `check`：共用 UI、前端类型和产物、Cargo 锁定依赖检查。
- `release`：Tauri Release 完整编译与链接，不生成安装包。
- `bundle`：Mac `.app` / Windows NSIS 基线包；关闭应用和更新包签名，仅用于验证，不能作为正式发布包。
- Windows 默认构建保留现有 Vulkan 功能，需要 Vulkan SDK（含 glslc 和 SPIRV-Headers）、MSVC C++ 工具链等现有依赖。
- Windows 无 Vulkan SDK 的首轮 CI 可显式使用 `npm run baseline -- bundle --cpu`，只在该次进程关闭原生库 Vulkan 构建。CPU 通过不能视为默认 Vulkan 路线通过，也不代表 GPU 已验证。
- Node / Rust / CMake / MSVC / WebView2 和所需原生库应先由 CI 环境配置；本脚本不自动安装工具，不读签名私钥，不上传源码或产物。
- 结果写入忽略目录 `build-reports/<时间>-<平台>-<模式>/`：`report.json` 和各步骤日志。失败返回非零退出码，后续步骤停止。
- Windows 构建显式指定 `x86_64-pc-windows-msvc`。`build.rs` 收集 transcribe 动态库；随后 `copy-dlls.cjs` 从本次 Cargo 产物目录补充 DirectML，并从 Visual Studio 的 `VCToolsRedistDir` 补充 MSVC 运行库。所有 DLL 检查通过后才运行 NSIS 打包。Cargo 产物目录由 metadata 解析，支持 `CARGO_TARGET_DIR`。

## Gitee Windows 仓库接入

指定仓库：https://gitee.com/baobaoshinib/good-say-windows

2026-10-20 读取到默认分支 `master`，提交 `18d44e3`，仅含 README 文件。尚未复制客户端源码，未推送本次代码，未关联或执行 Windows CI。

CI 服务需要真实 Windows runner；创建 Gitee 仓库不会自动提供 Windows 编译机。确定 Gitee Go 可用执行环境或外部 Windows CI 入口后，将上述命令配置为依次执行的任务，并保留失败日志。

应同步同一客户端源码提交，避免长期维护分叉的 Mac / Windows 业务代码。同步前保留目标仓库历史，使用正常提交或合并，不强推覆盖。正式打包资产与模型/密钥不加入源码同步。

产物归档：`build-reports/**`、实际 Cargo target 目录下的 `release/bundle/**` 及安装器校验和。`CARGO_TARGET_DIR` 存在时按该目录收集，不假定固定路径。

Gitee 官方外部 CI 接入参考：https://help.gitee.com/devops/connect/Azure-PipeLine
