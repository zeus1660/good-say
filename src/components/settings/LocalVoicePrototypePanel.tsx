import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { BrowserPcmSink, BufferedPreviewSink, LocalBf16Prototype, readLocalVoiceResource } from '../../services/localVoicePrototype.ts';
import { VoiceSessionOwner } from '../../services/voiceSessionOwner.ts';

type Profile = { id: string; name: string };
type ModelStatus = { supported: boolean; runtimeReady: boolean; modelReady: boolean; ready: boolean; modelName: string; modelSizeGb: number; message: string };
const BF16_MODEL = 'qwen3-tts-1.7b-base-bf16';
const LIGHT_MODEL = 'qwen3-tts-0.6b-base-4bit';
const sampleText = {
  zh: '你好，很高兴再次听到你的声音。今天我们先用一小段自然的对话，感受语速、语调和音色是否像你。',
  en: 'Hello, it is good to hear your voice again. Let us take a moment to listen to the rhythm, tone, and warmth of this short conversation.',
};

/** Shown only when the explicit local BF16 development runtime is configured. */
export default function LocalVoicePrototypePanel({ profiles, selectedProfileId }: { profiles: Profile[]; selectedProfileId?: string }) {
  const [modelStatus, setModelStatus] = useState<ModelStatus | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [installingRuntime, setInstallingRuntime] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [profileId, setProfileId] = useState('');
  const [modelId, setModelId] = useState(BF16_MODEL);
  const [language, setLanguage] = useState<'zh' | 'en'>('zh');
  const [text, setText] = useState(sampleText.zh);
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [volume, setVolume] = useState(60);
  const owner = useRef<VoiceSessionOwner | null>(null);
  const sink = useRef<BrowserPcmSink | null>(null);
  const previewSink = useRef<BufferedPreviewSink | null>(null);
  const sessionKey = useRef('');
  const timer = useRef<number | null>(null);
  const idleTimer = useRef<number | null>(null);
  const mounted = useRef(true);

  const releaseSession = useCallback(async () => {
    if (timer.current !== null) { window.clearInterval(timer.current); timer.current = null; }
    if (idleTimer.current !== null) { window.clearTimeout(idleTimer.current); idleTimer.current = null; }
    const oldOwner = owner.current;
    const oldSink = sink.current;
    owner.current = null;
    sink.current = null;
    previewSink.current = null;
    sessionKey.current = '';
    await oldOwner?.stop().catch(() => undefined);
    await oldSink?.close().catch(() => undefined);
  }, []);

  const stop = useCallback(async () => {
    await releaseSession();
    if (mounted.current) { setBusy(false); setStatus('已停止并清空待播声音'); }
  }, [releaseSession]);

  useEffect(() => {
    mounted.current = true;
    let unlisten: (() => void) | undefined;
    void listen<{ modelId: string; downloaded: number; total: number }>('local-voice-model-progress', event => {
      if (mounted.current) setDownloadProgress(Math.min(100, Math.round(event.payload.downloaded / event.payload.total * 100)));
    }).then(value => { if (mounted.current) unlisten = value; else value(); });
    return () => {
      mounted.current = false;
      unlisten?.();
      void releaseSession();
    };
  }, [releaseSession]);
  useEffect(() => {
    let active = true;
    setModelStatus(null);
    setDownloadProgress(0);
    invoke<ModelStatus>('local_voice_model_status', { modelId }).then(value => {
      if (active && mounted.current) setModelStatus(value);
    }).catch(error => { if (active && mounted.current) setStatus(`读取模型状态失败：${String(error)}`); });
    return () => { active = false; };
  }, [modelId]);
  useEffect(() => {
    if (profileId && !profiles.some(profile => profile.id === profileId)) {
      void stop();
      setProfileId(profiles[0]?.id ?? '');
    } else if (!profileId && profiles.length) setProfileId(profiles[0].id);
  }, [profileId, profiles, stop]);
  useEffect(() => {
    if (selectedProfileId && profiles.some(profile => profile.id === selectedProfileId)) {
      setProfileId(selectedProfileId);
      setStatus('已选择声音档案，可修改文字后开始试听');
    }
  }, [selectedProfileId, profiles]);
  useEffect(() => {
    if (owner.current && sessionKey.current !== `${modelId}:${profileId}`) void stop();
  }, [modelId, profileId, stop]);

  async function play() {
    if (!profileId || !text.trim() || busy) return;
    setBusy(true);
    let session = owner.current;
    let preview = previewSink.current;
    let succeeded = false;
    try {
      if (idleTimer.current !== null) { window.clearTimeout(idleTimer.current); idleTimer.current = null; }
      if (session && (sessionKey.current !== `${modelId}:${profileId}` || session.state !== 'ready')) {
        await releaseSession();
        session = null;
        preview = null;
      }
      if (!session || !preview) {
        setStatus('正在加载本机模型…');
        const playback = new BrowserPcmSink(volume / 100, 'continuous');
        const adapter = new LocalBf16Prototype(profileId, modelId);
        preview = new BufferedPreviewSink(playback, () => {
          if (mounted.current) setStatus('正在边生成边播放…');
        });
        session = new VoiceSessionOwner(crypto.randomUUID(), adapter, preview, adapter);
        sink.current = playback;
        previewSink.current = preview;
        owner.current = session;
        sessionKey.current = `${modelId}:${profileId}`;
        const activeSession = session;
        timer.current = window.setInterval(() => {
          void readLocalVoiceResource().then(async (sample) => {
            if (owner.current !== activeSession) return;
            const result = await activeSession.observeResource(sample);
            if (result.action === 'pause' && mounted.current) setStatus('内存压力较高，已暂停译声');
            if (result.action === 'resume' && mounted.current) setStatus('资源已恢复，请重新试听');
          }).catch((error) => { if (mounted.current) setStatus(`内存监测失败：${String(error)}`); });
        }, 2000);
        await session.start();
      }
      if (session.state !== 'ready') throw new Error('本机资源不足，声音模型已暂停');
      if (mounted.current) setStatus('正在准备播放缓冲，随后边生成边播放…');
      const result = await session.speak({ provider: 'local', modelId,
        voiceId: profileId, utteranceId: crypto.randomUUID(), text: text.trim(), language });
      if (result === 'completed') {
        if (mounted.current) setStatus('声音已生成，正在播放剩余内容…');
        await preview.finish();
        succeeded = true;
        if (mounted.current && owner.current === session) setStatus('试听完成；再次试听会更快');
      } else if (mounted.current) setStatus(`本轮已结束：${result}`);
    } catch (error) {
      if (mounted.current && owner.current === session) setStatus(`试听失败：${String(error)}`);
    } finally {
      if (owner.current === session) {
        if (!succeeded) await releaseSession();
        else idleTimer.current = window.setTimeout(() => { void releaseSession(); }, 120_000);
        if (mounted.current) setBusy(false);
      }
    }
  }
  async function downloadModel() {
    if (downloading) return;
    setDownloading(true); setDownloadProgress(0); setStatus('正在下载并校验固定版本的声音模型…');
    try {
      const result = await invoke<ModelStatus>('download_local_voice_model', { modelId });
      if (mounted.current) { setModelStatus(result); setStatus(result.ready ? '模型已就绪，可以开始试听' : result.message); }
    } catch (error) { if (mounted.current) setStatus(`模型下载失败：${String(error)}`); }
    finally { if (mounted.current) setDownloading(false); }
  }
  async function installRuntime() {
    if (installingRuntime) return;
    setInstallingRuntime(true); setStatus('正在安装本机声音运行环境…');
    try {
      await invoke<ModelStatus>('install_local_voice_runtime');
      const result = await invoke<ModelStatus>('local_voice_model_status', { modelId });
      if (mounted.current) { setModelStatus(result); setStatus(result.ready ? '模型已就绪，可以开始试听' : result.message); }
    } catch (error) { if (mounted.current) setStatus(`运行环境安装失败：${String(error)}`); }
    finally { if (mounted.current) setInstallingRuntime(false); }
  }

  if (profiles.length === 0) return null;
  return <section className="mt-5 rounded-2xl border border-brand/15 bg-white/70 p-5 space-y-3 text-sm">
    <div><h3 className="font-semibold text-brand-deep">克隆声音评测</h3>
      <p className="text-brand/80 mt-1">选一份录音，输入中英文短句，生成后直接回听。声音在本机处理。</p></div>
    <label className="block max-w-md">声音模型<select className="mt-1 block w-full rounded-xl border border-brand/15 bg-white p-2" value={modelId} disabled={busy || downloading} onChange={event => setModelId(event.target.value)}><option value={BF16_MODEL}>Qwen3-TTS 1.7B BF16 · 推荐</option><option value={LIGHT_MODEL}>Qwen3-TTS 0.6B 4bit · 轻量对照</option></select></label>
    {modelStatus && !modelStatus.ready && <div className="rounded-xl bg-amber-50 px-4 py-3 text-amber-900 space-y-2">
      <p role="status">{modelStatus.message}。已保存的录音不受影响。</p>
      {modelStatus.supported && !modelStatus.modelReady && <div className="flex flex-wrap items-center gap-3"><button type="button" disabled={downloading} className="rounded-lg bg-brand-deep px-3 py-2 text-white disabled:opacity-50" onClick={() => void downloadModel()}>{downloading ? `下载中 ${downloadProgress}%` : `下载${modelStatus.modelName} · 约 ${modelStatus.modelSizeGb} GB`}</button><span>下载后会校验模型文件</span></div>}
      {modelStatus.supported && !modelStatus.runtimeReady && <div className="flex flex-wrap items-center gap-3"><button type="button" disabled={installingRuntime} className="rounded-lg border border-brand/25 bg-white px-3 py-2 text-brand-deep disabled:opacity-50" onClick={() => void installRuntime()}>{installingRuntime ? '正在安装运行环境…' : '安装声音运行环境 · 约 0.5 GB'}</button><span>模型和运行环境都就绪后即可试听</span></div>}
    </div>}
    <div className="grid gap-3 sm:grid-cols-2">
      <label>声音档案<select className="mt-1 block w-full rounded-xl border border-brand/15 bg-white p-2" value={profileId} disabled={busy} onChange={event => setProfileId(event.target.value)}>{profiles.map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}</select></label>
      <label>输出语言<select className="mt-1 block w-full rounded-xl border border-brand/15 bg-white p-2" value={language} disabled={busy} onChange={event => { const next = event.target.value as 'zh' | 'en'; if (text === sampleText[language]) setText(sampleText[next]); setLanguage(next); }}><option value="zh">中文</option><option value="en">英语</option></select></label>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2"><span>试听文字</span><div className="flex gap-2"><button type="button" disabled={busy} className="rounded-lg border border-brand/15 px-2 py-1 disabled:opacity-40" onClick={() => { setLanguage('zh'); setText(sampleText.zh); }}>填入中文示例</button><button type="button" disabled={busy} className="rounded-lg border border-brand/15 px-2 py-1 disabled:opacity-40" onClick={() => { setLanguage('en'); setText(sampleText.en); }}>填入英文示例</button></div></div>
    <textarea aria-label="试听文字" className="block w-full rounded-xl border border-brand/15 bg-white p-3 min-h-24" maxLength={600} value={text} disabled={busy} onChange={event => setText(event.target.value)} />
    <label className="flex items-center gap-3 max-w-sm">播放音量
      <input type="range" min="0" max="100" step="5" value={volume} aria-label="播放音量"
        className="min-w-0 flex-1 accent-brand-deep" onChange={event => {
          const next = Number(event.target.value);
          setVolume(next);
          sink.current?.setVolume(next / 100);
        }} />
      <output className="w-10 text-right tabular-nums">{volume}%</output>
    </label>
    <div className="flex items-center gap-3"><button className="px-4 py-2 rounded-xl bg-brand-deep text-white disabled:opacity-40" disabled={busy || !text.trim() || !modelStatus?.ready} onClick={() => void play()}>开始克隆试听</button><button className="px-4 py-2 rounded-xl border border-brand/15 disabled:opacity-40" disabled={!busy} onClick={() => void stop()}>停止</button><span role="status" className="text-brand-deep">{status}</span></div>
  </section>;
}
