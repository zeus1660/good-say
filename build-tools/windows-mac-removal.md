# W0-T5 Mac 专属代码删除清单

状态：用户已专项确认；本清单中的 38 个独立文件与共用文件内的 Mac 分支已清理。Windows 构建、NSIS、本机安装启动与保留数据卸载均已复验。

依据：上游 `61a17e0`、Windows 分支 `866e686` 及 W0-T4 运行时打包修复。
删除后必须重新验证 CPU/Vulkan 构建、NSIS 打包与本机安装启动。

## 1. 整文件删除

以下文件提供 Mac 构建、MLX 评测、ScreenCaptureKit 或 Mac 键盘钩子。

```text
build-release-mac.sh
setup.sh
build-tools/build-mac-asr-probe.py
build-tools/mac-asr-endpoint-probe.py
build-tools/mac-asr-endpoint-tts-batch.py
build-tools/mac-asr-known-audio.py
build-tools/mac-asr-slice-probe.py
build-tools/mac-asr-stream-tts.py
build-tools/mac-asr-tts-concurrency.py
build-tools/mac-asr-worker.cpp
build-tools/mac-chatterbox-benchmark.py
build-tools/mac-local-voice-bridge-probe.py
build-tools/mac-local-voice-worker.py
build-tools/mac-playback-probe.py
build-tools/mac-qwen-chunk-sweep.py
build-tools/mac-qwen-session-benchmark.py
build-tools/mac-qwen-soak.py
build-tools/mac-resource-recovery-probe.py
build-tools/mac-streaming-playback-probe.py
build-tools/mac-summarize-voice-batch.py
build-tools/mac-tts-benchmark.py
build-tools/mac-tts-requirements.lock.txt
build-tools/mac-voice-validation-batch.py
build-tools/mac_audio_endpoints.py
build-tools/mac_qwen_session.py
build-tools/mac_resource_policy.py
build-tools/prepare-mac-asr.py
build-tools/prepare-mac-chatterbox.py
build-tools/prepare-mac-tts.py
build-tools/run-mac-voice-preview.sh
build-tools/test_mac_audio_endpoints.py
build-tools/test_mac_probe_protocol.py
build-tools/test_mac_resource_policy.py
build-tools/打开本机克隆评测.command
src-tauri/entitlements.plist
src-tauri/gen/schemas/macOS-schema.json
src-tauri/plugins/keyhook/src/macos.rs
src-tauri/src/audio/system_capture.rs
```

`system_capture.rs` 的模块注册已删除；Windows 系统收音仍标为不可用，由 W4 实现。

## 2. 只删除 Mac 分支或配置

| 文件 | 修改范围 |
|---|---|
| `src-tauri/Cargo.toml` | Mac 专属依赖、Metal feature、`macos-private-api` feature；保留 Windows 依赖 |
| `src-tauri/plugins/keyhook/Cargo.toml` | Mac 专属依赖 |
| `src-tauri/Cargo.lock` | 由 Cargo 更新；允许依赖图仍保留传递依赖的其他平台包 |
| `src-tauri/tauri.conf.json` | Mac 资源、entitlements、`macOSPrivateApi`、`dmg/app` targets；保留 NSIS 与更新公钥 |
| `src-tauri/build.rs` | Swift rpath 与 Mac 动态库分支；保留 Windows staging |
| `src-tauri/plugins/keyhook/src/lib.rs` | `mod macos` 与 Mac hook 调用；保留 Windows hook |
| `src-tauri/src/audio/mod.rs` | ScreenCaptureKit 模块注册和导出 |
| `src-tauri/src/audio/capture.rs` | Mac 系统采集分支；保留 Windows 麦克风和不可用提示 |
| `src-tauri/src/main.rs` | Mac 权限、窗口、菜单、启动项等分支；保留共享命令签名与 Windows 实现 |
| `src-tauri/src/commands/transcribe.rs` | Mac 专用分支 |
| `src-tauri/src/crash_report.rs` | Mac 信号处理分支 |
| `src-tauri/src/credential_store.rs` | Mac Keychain 分支；保留 Windows 凭据存储 |
| `src-tauri/src/log_settings.rs` | Mac 日志目录打开方式 |
| `src-tauri/src/paths.rs` | `.app` 资源查找；保持 GoodSay 用户数据路径 |
| `src-tauri/src/permissions.rs` | TCC、AX、签名检测实现；保留前端所需命令及 Windows 行为 |
| `src-tauri/src/report_fs.rs` | Mac 文件操作分支 |
| `src-tauri/src/updater.rs` | Mac 安装路径；保留 API、公钥、签名验证与 Windows 更新逻辑 |
| `src-tauri/src/utils/downloader.rs` | Mac 专用分支 |
| `src-tauri/src/local_voice.rs` | MLX/Python 环境安装和启动实现；保留命令与状态结构，明确 Windows 运行时尚未接入 |
| `src-tauri/src/meeting_virtual_output.rs` | BlackHole/Loopback 设备筛选和 Mac 启动分支；保留 PCM 验证、队列与会话协议 |
| `build-tools/platform-baseline.mjs` | Mac 构建分支；保留 Windows CPU/Vulkan 与证据输出 |
| `.github/workflows/check.yml` | Mac job；Windows job 统一到 baseline，属于 W0-T6 |

## 3. 保留的共用代码与参考

- `src/services/localVoicePrototype.ts` 不能整文件删除：包含共用 PCM 播放器、缓冲、事件身份过滤。
- `MeetingVoicePrototypeControl.tsx`、`LocalVoicePrototypePanel.tsx` 保留界面结构；不可用的 Windows 克隆声音显示明确状态，W2/W3 再接入。
- `voiceSynthesis.ts`、`voiceSessionOwner.ts`、字幕、翻译、声音档案、队列和用户数据格式不变。
- `build-tools/mac-tts.md`、三个 Mac 评测模型 JSON 保留为历史参考，不能当作 Windows 验收证据。
- `patches/transcribe-cpp-sys-0.1.3` 中第三方跨平台源文件不做批量删除。Windows 构建依赖这套原生库。
- `.icns` 等无执行作用的历史资源本轮不作额外清理。

## 4. 验收边界

- 删除 Mac 实现不能将 Windows 占位命令标为已完成。
- 现有 Windows 麦克风、启动、安装、更新代码不得因清理失效。
- 在 `UPSTREAM.md` 登记本清单及对应提交。
- 所有删除均通过本地 Git 提交记录，未经授权不 push。
