# Mac P0 声音评测

当前优先 Mac；Windows 执行环境暂缓，但平台依赖仍隔离。所有参考录音留在本机，脚本不自动播放或录音，不上传样本。

## 独立环境

不要在客户端或系统 Python 中直接安装。以 Python 3.13 的独立环境为例：

```text
uv venv --python python3.13 <评测目录>/.venv
uv pip sync --system-certs --no-cache --python <评测目录>/.venv/bin/python build-tools/mac-tts-requirements.lock.txt
```

本次固定 `mlx-audio==0.6.0`、`mlx==0.32.4`，其余实际依赖见锁定清单。若普通 `pip` 遇到证书错误，应正确配置系统信任库，不关闭 HTTPS 验证。

## 普通声音基线

```text
<环境>/bin/python build-tools/mac-tts-benchmark.py --engine say --output <新结果目录>/system-say --repeats 2
```

使用本机已安装的中文 Tingting 和英文 Samantha。只测系统预设声音文件合成，不是声音克隆；不测实际扬声器首声时间，Python 的进程内存统计不包含 say 子进程。

## 克隆候选模型

本轮仅下载 `mac-tts-model.json` 指定的一个 Qwen3-TTS 0.6B Base MLX 4bit 修订。模型文件约 1.71 GB，脚本要求下载前额外保留 2 GiB 空间，不自动删除任何用户文件。

```text
<环境>/bin/python build-tools/prepare-mac-tts.py --model-dir <评测目录>/models/qwen-base
<环境>/bin/python build-tools/prepare-mac-tts.py --model-dir <评测目录>/models/qwen-base --download
```

第一条仅显示预算；第二条才下载，随后核对两个权重的 SHA-256。模型来自社区转换，运行时和其他依赖许可仍需分别核对；固定修订不表示已完成商业分发审查。

## 参考录音准备后

录制 10～20 秒单人自然语音，安静环境，提供逐字一致的 UTF-8 文字文件。无需先购买麦克风；样本不足或杂音多时再改进。

```text
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-tts-benchmark.py --engine mlx --model-dir <模型目录> --reference-audio <参考.wav> --reference-text-file <参考.txt> --stream --output <新结果目录>/clone-stream --repeats 2
```

- `--stream` 测模型实际返回块的时间；不加时按整句生成，首返回不能宣传成句内低延迟。
- 无录音时可以显式选择 `--allow-unconditioned` 做 Base 模型技术探测；该结果不是克隆，也不是 CustomVoice 预设声线，不能评价“像不像用户”。
- 生成前确保输出目录不存在，防止覆盖上次测量。结果包含 WAV、耗时、音频时长、RTF、进程/MLX 内存、依赖版本与模型来源。
- 模型加载时间与合成时间分别统计；第一条合成可能有初始化开销，后续为同进程调用，不能代替多次独立冷启动。
- 脚本未实现 P95 稳定性、ASR/翻译并发、外放回声或实际设备首声测量；后续逐项增加。
- 用户样本、生成音频和下载权重放在仓库外或忽略目录，不提交到 Git。

资料：MLX Audio 官方克隆说明 https://github.com/Blaizzy/mlx-audio/blob/main/docs/guides/voice-cloning.md

模型： https://huggingface.co/mlx-community/Qwen3-TTS-12Hz-0.6B-Base-4bit

## Mac 本机播放与打断探测

`mac-playback-probe.py` 是 P0 评测原型，尚未接入 Rust/Tauri 客户端播放器。

```text
<环境>/bin/python build-tools/mac-playback-probe.py
<环境>/bin/python build-tools/mac-playback-probe.py --play --first <较长测试.wav> --next <下一句.wav> --output <新的结果目录> --gain 0.08 --stop-strategy abort
```

- 默认只读取输出设备信息；`--play` 才以低增益播放已有音频。不打开麦克风、不访问网络，不改变系统默认设备。
- 可用 `--device <索引>` 在这次探测中选择输出设备；索引需当次确认，不能长期硬编码。
- `queue-only` 只清应用队列，测下一次静音回调；`abort` 另外调用驱动中止，测中止返回确认，然后重新启动播放。
- 同时验证取消后注入的旧代次数据被拒绝，下一代次可播放，旧代次没有新增提交帧。这里的迟到音频是人工注入的场景，尚不是实际模型推理取消测试。
- 两种停止指标不同；它们都不是麦克风或外部设备测出的实际尾音时间，不能据此宣称扬声器 300ms 内静音。
- 当前没有设备热切换、真实流式合成接入、ASR 并发、AEC 或长时间运行验收。

## 离线模型 → 实际输出 → 打断 → 新任务

```text
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-streaming-playback-probe.py --model-dir <模型目录> --output <新的结果目录> --play --gain 0.08
```

- 可用 `--device <当次设备索引>` 选择这次播放目标，不改系统默认输出。
- 模型在独立 spawn 进程中生成 PCM，经本机 Pipe 交给输出队列；不等待整句完成才播放。
- 长中文生成开始后，父进程取消代次并中止驱动；工作进程在块边界观察取消，关闭生成器并重置固定版本解码器状态。
- 已经在途的旧音频由父进程按代次丢弃；这是实际模型块，不是之前的人工注入样例。
- 等旧任务结束后再开始下一句英文，验证解码器状态清理和播放恢复。模型不是任意时刻可抢占；驱动停播与推理结束分别计时。
- 固定本机模型修订、离线模式、随机种子 0。没有参考音频，属于技术探测；不证明克隆质量或文字忠实度。
- 输出原始 JSON 记录首 PCM、首输出回调、驱动中止、工作进程结束、迟到块、队列峰值和欠载等。音频设备缓冲与实际发声未做声学测量，不可将输出回调当作听到声音的时间。
- 仍是 P0 原型，尚未接入 Rust/Tauri 产品、真实 ASR/翻译并发、外放 AEC 或长时间运行。

## Qwen 高精度质量对照

`mac-tts-quality-model.json` 固定 1.7B Base BF16 修订和权重 SHA-256。用于回应小模型音色不满意的问题，不代表必然更像用户或能够实时运行。

```text
<环境>/bin/python build-tools/prepare-mac-tts.py --manifest build-tools/mac-tts-quality-model.json --model-dir <模型目录>/qwen-1.7b-bf16 --reuse-from <已有的qwen-0.6b模型目录> --download --xet
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-tts-benchmark.py --engine mlx --model-dir <模型目录>/qwen-1.7b-bf16 --reference-audio <本人中文.wav> --reference-text-file <逐字对应中文.txt> --repeats 1 --output <新的质量结果目录>
```

- `--reuse-from` 只复用 SHA-256 与目标清单一致的权重，不靠同名文件判断；原始模型不删除。
- `--xet` 使用已有的 Hugging Face Xet 下载器；不改变 HTTPS 校验。没有该组件时使用默认下载方式。
- 第一轮不加 `--stream`，评估整句音色与发音；此时首返回值代表整句返回，不能称为流式首声延迟。通过试听后再使用相同参考执行 `--stream` 对照。
- 用户要求是中文参考→中文及英文都保持本人音色，不能仅以增加英文录音绕过跨语言要求。

## BF16 常驻参考会话、流式及打断

`mac_qwen_session.py` 是固定 mlx-audio 0.6.0 的单模型/单参考适配原型，不修改安装环境。重用文件解码、说话人特征及上游 ICL 编码缓存；取消/关闭生成器时复位解码状态。不同参考不得共享该会话。

```text
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-qwen-session-benchmark.py --model-dir <BF16目录> --reference-audio <中文.wav> --reference-text-file <中文.txt> --output <新的对照目录>
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-qwen-chunk-sweep.py --model-dir <BF16目录> --reference-audio <中文.wav> --reference-text-file <中文.txt> --output <新的块对照目录>
HF_HUB_OFFLINE=1 <环境>/bin/python build-tools/mac-streaming-playback-probe.py --model-dir <BF16目录> --reference-audio <中文.wav> --reference-text-file <中文.txt> --output <新的播放目录> --play --device <本次输出设备索引> --gain 0.05
```

- 前两条只生成文件，不自动播放；第三条是显式低音量输出，不打开麦克风。
- 缓存/非缓存流式 PCM 一致性与流式/整句解码一致性是不同问题，两者分别记录；必须保留用户认可的完整句作音色基准。
- 播放报告额外记录首声之后、模型仍在生产时的应用队列静音帧，不能只用 PortAudio 驱动欠载为零来判断音频连续。
- 当前 BF16 短样本 RTF 仍略高于 1；本机首块和驱动取消通过，不等于长时实时、ASR/翻译并发或音质通过。

较长段落可通过同一块对比脚本加 `--long --intervals 0.5` 运行到新目录。本机首轮总 RTF 为 0.978/0.964，首块后约 0.95；这修正了只看短句总 RTF 的判断，但余量很小，仍需重复、长时和 ASR/翻译并发测量，不能提前标记同传实时通过。

## 连续生成与本地识别并发

- `mac-qwen-soak.py --minutes 10`：同样的 model/reference/output 参数，静默生成并每五个请求在块边界关闭一个生成器，随后检查恢复；不播放、不录音、不联网，不保存整轮音频，只留时延、音频摘要和内存记录。块边界关闭不是 GPU 任意抢占；驱动打断沿用独立播放验证。
- `build-mac-asr-probe.py --output <评测目录>/tools/mac-asr-worker`：只链接现有 Release 原生识别库，缺少缓存时明确失败，不重新生成 Debug 目录。使用匹配安装头文件，探针启动时核对 ABI 结构尺寸。
- `mac-asr-tts-concurrency.py`：参数为 `--model-dir --reference-audio --reference-text-file --asr-worker --asr-model --asr-pcm --output`，各路径均指已有本地文件；ASR 输入为 **16kHz、单声道、小端 float32 裸 PCM**。比较两模型驻留条件下各自单独运行及重叠运行。ASR Metal、2 线程、n_ctx=2048；ASR 请求在同模型内串行，遵守原生库并发限制。
- 并发探针不调用已配置翻译服务，不测完整客户端、音频设备、AEC 或真实输入采集；不能据此宣称完整同传链路通过。
- 十分钟初测不能替代后续更长运行、不同温度/负载及多次重复验收。Metal/MLX 内存口径与进程 RSS 不相同，不把二者简单相加或以 RSS 很小推断总内存很小。

## 批量识别 / BF16 验证入口

- `mac-voice-validation-batch.py`：先中文基线，后 4/6 线程各多轮并发；任一高负载阶段失败会跳过后续阶段。`batch-report.json` 保存命令及实际完成阶段。
- `mac-asr-endpoint-tts-batch.py`：固定因果停顿边界、多轮资源重叠；逐轮 PCM SHA、活跃/缓存 MLX 内存，以及系统 swap / 两个子进程 RSS 采样。RSS 不能代表完整 GPU / 统一内存占用。
- `mac-summarize-voice-batch.py`：生成文本一致性、脚本字符差异及延迟分布；不外推通用准确率。
- `mac-asr-known-audio.py`：已有中英生成音频的内容控制；Qwen 使用批量接口，Parakeet 可用原生流式。
- `prepare-mac-asr.py`：从保存的公开仓库元数据固定修订下载，完整 SHA256 校验；候选清单在 `mac-asr-evaluation-models.json`，不是产品默认配置。
- `python3 -m unittest discover -s build-tools -p 'test_mac*.py'`：轻量因果切段及故障协议检查，不加载模型。

2026-10-20：0.6B Q8 六轮短并发完成，但计划二十轮的持续试验因保护提前停止；1.7B Q8 也在同时预热时触发保护。不能把正常退出或已计划轮数当作稳定性通过。详见笔记《模型批量验证记录_20261020》。

## 资源调度与恢复补测

- `mac-asr-endpoint-tts-batch.py --load-order tts-first --trim-between-rounds`：BF16 先单独准备与预热，再加载识别；轮间可释放临时缓存。其余模型路径、录音参数与前述批次相同。
- `mac_resource_policy.py`：单拥有者的试验策略，输入用户态压力等级、swap 和单调时钟；输出暂停/恢复/保持事件及 generation。没有执行 OS 操作，也未接入客户端。
- `mac-resource-recovery-probe.py`：故障注入触发实际 BF16 取消、进程退出、冷却重载，检查短句 PCM 和旧代次门控。无 ASR 或音频播放，不故意制造系统内存压力。
- `test_mac_resource_policy.py`：11 个策略检查，统一轻量测试现为 19 项。

记录见笔记《内存调度与恢复验证》。新加载组合可完成短批次，但 RTF 部分仍大于 1，不能当作持续实时通过。
