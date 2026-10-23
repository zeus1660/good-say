import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import type { MeetingSessionState } from '../services/meeting.ts';
import { meetingService } from '../services/meeting.ts';
import { MeetingVoiceQueue } from '../services/meetingVoiceQueue.ts';
import { BrowserPcmSink, LocalBf16Prototype, readLocalVoiceResource } from '../services/localVoicePrototype.ts';
import { MeetingVirtualOutputSink } from '../services/meetingVirtualOutput.ts';
import { VoiceSessionOwner } from '../services/voiceSessionOwner.ts';

type Profile = { id: string; name: string };

/** Explicit Mac development preview; a production meeting voice runtime is not bundled yet. */
export default function MeetingVoicePrototypeControl({ state }: { state: MeetingSessionState }) {
  const [available, setAvailable] = useState(false);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profileId, setProfileId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [outputMode, setOutputMode] = useState<'local' | 'virtual'>('local');
  const [virtualDevices, setVirtualDevices] = useState<string[]>([]);
  const [virtualDevice, setVirtualDevice] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const starting = useRef(false);
  const stopping = useRef<Promise<void> | null>(null);
  const operationGeneration = useRef(0);
  const runtime = useRef<{
    owner: VoiceSessionOwner; sink: BrowserPcmSink | MeetingVirtualOutputSink; queue: MeetingVoiceQueue;
    timer: number | null; stopped: boolean; pumping: boolean; monitoring: boolean; profileId: string;
  } | null>(null);

  useEffect(() => {
    mounted.current = true;
    void invoke<boolean>('local_voice_available').then(async (ok) => {
      if (!ok) return;
      const items = await invoke<Profile[]>('list_voice_references');
      if (mounted.current) {
        setAvailable(true);
        setProfiles(items);
        setProfileId(items[0]?.id ?? '');
      }
    }).catch(() => undefined);
    void invoke<string[]>('list_meeting_virtual_outputs').then((devices) => {
      if (mounted.current) {
        setVirtualDevices(devices);
        setVirtualDevice(devices[0] ?? '');
      }
    }).catch(() => undefined);
    return () => {
      mounted.current = false;
      void stop();
    };
  }, []);

  useEffect(() => {
    if (!state.active && runtime.current) void stop();
    else if (runtime.current) {
      runtime.current.queue.ingest(state);
      if (runtime.current.queue.overloaded) void stop('译声积压超过约 12 秒，已暂停播报；字幕继续显示。可手动重新开启，只播报后续译文');
      else void pump(runtime.current);
    }
  }, [state]);

  async function stop(message = '译声已停止；原文和译文仍保留') {
    operationGeneration.current += 1;
    if (stopping.current) return stopping.current;
    const current = runtime.current;
    runtime.current = null;
    if (mounted.current) setEnabled(false);
    if (!current || current.stopped) {
      if (mounted.current) {
        setStatus(message);
        setBusy(starting.current);
      }
      return;
    }
    current.stopped = true;
    current.queue.clear();
    if (current.timer !== null) window.clearInterval(current.timer);
    if (mounted.current) setBusy(true);
    const task = (async () => {
      await current.owner.stop().catch(() => undefined);
      await current.sink.close().catch(() => undefined);
    })();
    stopping.current = task;
    try {
      await task;
      if (mounted.current) setStatus(message);
    } finally {
      if (stopping.current === task) stopping.current = null;
      if (mounted.current) setBusy(starting.current);
    }
  }

  async function pump(current: NonNullable<typeof runtime.current>) {
    if (current.pumping || current.stopped || current.owner.state !== 'ready') return;
    current.pumping = true;
    try {
      while (!current.stopped && current.owner.state === 'ready') {
        const item = current.queue.take();
        if (!item) break;
        if (mounted.current) setStatus(`正在播报译文 · 待播 ${current.queue.length} 句`);
        const result = await current.owner.speak({ provider: 'local', modelId: 'qwen3-tts-1.7b-base-bf16',
          voiceId: current.profileId, utteranceId: crypto.randomUUID(), text: item.text, language: item.language });
        if (result !== 'completed') {
          if (!current.stopped) {
            const reason = current.owner.lastError ?? result;
            await stop();
            if (mounted.current) setStatus(`译声未完成：${reason}`);
          }
          break;
        }
        await current.sink.drain();
      }
      if (!current.stopped && current.owner.state === 'ready' && mounted.current) {
        setStatus(current.queue.length ? `待播 ${current.queue.length} 句` : '等待新译文');
      }
    } catch (error) {
      if (!current.stopped) {
        await stop();
        if (mounted.current) setStatus(`译声播放失败：${String(error)}；字幕继续显示`);
      }
    } finally { current.pumping = false; }
  }

  async function start() {
    if (runtime.current || starting.current || stopping.current) return;
    const snapshot = meetingService.getState();
    if (!snapshot.active || !profileId || ![snapshot.targetLanguage, ...Object.values(snapshot.trackTargets)].some(
      (language) => language === 'zh' || language === 'en',
    )) return;
    if (outputMode === 'virtual' && (!virtualDevice || !virtualDevices.includes(virtualDevice))) {
      setStatus('未检测到受支持的虚拟音频设备；会议输出无法启动');
      return;
    }
    starting.current = true;
    const generation = ++operationGeneration.current;
    if (mounted.current) setBusy(true);
    const sink = outputMode === 'virtual'
      ? new MeetingVirtualOutputSink(virtualDevice)
      : new BrowserPcmSink(0.6);
    try {
      await sink.activate();
      if (generation !== operationGeneration.current || !mounted.current || !meetingService.getState().active) {
        await sink.close().catch(() => undefined);
        return;
      }
      const adapter = new LocalBf16Prototype(profileId);
      const owner = new VoiceSessionOwner(crypto.randomUUID(), adapter, sink, adapter);
      const queue = new MeetingVoiceQueue();
      queue.markExisting(snapshot); // Never replay translations from before the explicit click.
      const current = { owner, sink, queue, timer: null as number | null, stopped: false, pumping: false, monitoring: false, profileId };
      runtime.current = current;
      if (mounted.current) {
        setEnabled(true);
        setStatus('正在加载本机声音模型…');
      }
      await owner.start();
      if (generation !== operationGeneration.current || current.stopped || runtime.current !== current || !meetingService.getState().active ||
          meetingService.getState().startedAt !== snapshot.startedAt) { await stop(); return; }
      const sample = await readLocalVoiceResource();
      if (generation !== operationGeneration.current || current.stopped || runtime.current !== current) return;
      const decision = await owner.observeResource(sample);
      if (generation !== operationGeneration.current || current.stopped || runtime.current !== current) return;
      if (decision.action === 'pause') throw new Error('内存监测异常或资源压力较高');
      current.timer = window.setInterval(() => {
        if (current.monitoring || runtime.current !== current || current.stopped) return;
        current.monitoring = true;
        void (async () => {
          try {
            const next = await readLocalVoiceResource();
            if (runtime.current !== current || current.stopped) return;
            if (current.sink instanceof MeetingVirtualOutputSink) {
              try { await current.sink.checkHealth(); }
              catch {
                await stop('虚拟音频设备已断开或无法输出，译声已停止；字幕继续显示');
                return;
              }
            }
            if (runtime.current !== current || current.stopped) return;
            const result = await owner.observeResource(next);
            if (runtime.current !== current || current.stopped) return;
            if (result.action === 'pause') {
              await stop();
              if (mounted.current) setStatus('内存压力较高，译声已暂停；字幕仍保留');
            }
          } catch {
            if (runtime.current === current && !current.stopped) {
              await stop('译声资源监测失败，译声已停止；字幕继续显示');
            }
          } finally {
            current.monitoring = false;
          }
        })();
      }, 2000);
      queue.ingest(meetingService.getState());
      if (queue.overloaded) {
        await stop('译声积压超过约 12 秒，已暂停播报；字幕继续显示。可手动重新开启，只播报后续译文');
        return;
      }
      setStatus(outputMode === 'virtual'
        ? `等待新译文 · 请在会议软件中将麦克风设为 ${virtualDevice} 并做远端试听`
        : '等待新译文');
      void pump(current);
    } catch (error) {
      const canceled = generation !== operationGeneration.current || !mounted.current;
      await stop();
      await sink.close().catch(() => undefined);
      if (mounted.current && !canceled) {
        setStatus(`无法启动本机译声：${String(error)}`);
      }
    } finally {
      starting.current = false;
      if (mounted.current) setBusy(stopping.current !== null);
    }
  }

  if (!available || profiles.length === 0) return null;
  const supported = [state.targetLanguage, ...Object.values(state.trackTargets)].some(
    (language) => language === 'zh' || language === 'en',
  );
  return <details className="group mx-5 mt-2 rounded-xl border border-brand-line/50 bg-white/55 text-sm">
    <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-2.5 font-medium text-brand-deep marker:hidden">
      <span>译声输出</span>
      <span className="flex min-w-0 items-center gap-2 text-xs font-normal text-brand/65">
        <span className="truncate" title={status}>{enabled ? status || '正在播报' : status || '未开启'}</span>
        <svg className="h-4 w-4 shrink-0 transition-transform group-open:rotate-180" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="m6 9 6 6 6-6" /></svg>
      </span>
    </summary>
    <div className="flex flex-wrap items-end gap-3 border-t border-brand-line/40 px-4 py-3 text-xs">
      <label className="flex flex-col gap-1 text-brand/70">输出方式
        <select aria-label="译声输出方式" value={outputMode} disabled={enabled || busy}
          onChange={event => setOutputMode(event.target.value as 'local' | 'virtual')}
          className="rounded-lg border border-brand/15 bg-white px-2 py-1.5 text-brand-deep">
          <option value="local">本机试听</option>
          <option value="virtual" disabled={virtualDevices.length === 0}>会议虚拟输入{virtualDevices.length === 0 ? '（未检测到设备）' : ''}</option>
        </select>
      </label>
      {outputMode === 'virtual' && <label className="flex flex-col gap-1 text-brand/70">虚拟设备
        <select aria-label="虚拟输出设备" value={virtualDevice} disabled={enabled || busy}
          onChange={event => setVirtualDevice(event.target.value)} className="rounded-lg border border-brand/15 bg-white px-2 py-1.5 text-brand-deep">
          {virtualDevices.map(name => <option key={name} value={name}>{name}</option>)}
        </select>
      </label>}
      <label className="flex flex-col gap-1 text-brand/70">声音档案
        <select aria-label="译声档案" value={profileId} disabled={enabled || busy} onChange={event => setProfileId(event.target.value)}
          className="rounded-lg border border-brand/15 bg-white px-2 py-1.5 text-brand-deep">{profiles.map(profile =>
          <option value={profile.id} key={profile.id}>{profile.name}</option>)}</select>
      </label>
      <button type="button" role="switch" aria-checked={enabled} disabled={!state.active || !supported || busy}
        onClick={() => { if (enabled) void stop(); else void start(); }}
        className="rounded-lg border border-brand-mint bg-white px-4 py-1.5 font-medium text-brand-deep hover:bg-brand-mint/10 disabled:opacity-40">
        {busy ? (enabled ? '正在停止或加载…' : '正在准备…') : enabled ? '停止译声' : '开启译声'}
      </button>
      <p role="status" className="basis-full text-brand/70">{supported ? status || (outputMode === 'virtual'
        ? '仅译声送往所选虚拟设备；会议软件须手动选同名输入，并在远端确认听不到原声'
        : '仅本机耳机试听，不会送入会议软件') : '目前仅支持中文和英语播报'}</p>
      {outputMode === 'virtual' && <p className="basis-full text-amber-800">会议软件须将麦克风设为 {virtualDevice}，请让对方试听确认只有译声。</p>}
      {virtualDevices.length === 0 && <p className="basis-full text-brand/60">未检测到 BlackHole 或 Loopback 虚拟设备；当前仅可本机试听。</p>}
    </div>
  </details>;
}
