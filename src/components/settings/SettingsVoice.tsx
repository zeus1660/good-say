import { useEffect, useRef, useState } from 'react';
import { invoke } from '../../utils/tauri';
import LocalVoicePrototypePanel from './LocalVoicePrototypePanel';

const passages = {
  zh: '今天的阳光很好，我想和你分享一个新的想法。无论我们来自哪里，说着哪一种语言，都可以认真倾听，清楚表达。请在明天下午三点前确认会议时间。如果计划有变化，也不用着急，我们可以一起找到更合适的方法。',
  en: 'Every voice tells a different story. Today, I would like to share a simple idea with you. When we listen carefully and speak clearly, we can understand each other better. Please confirm our meeting before three tomorrow afternoon. If the plan changes, we can find another way together.',
};
type Clip = { bytes: number[]; url: string; seconds: number };
type Profile = { id: string; name: string; english_text?: string };

async function toWav(blob: Blob): Promise<Clip> {
  const context = new AudioContext();
  try {
    const audio = await context.decodeAudioData(await blob.arrayBuffer());
    if (audio.duration < 10 || audio.duration > 65) throw new Error('请录制至少 10 秒，建议自然朗读 20～40 秒。');
    const samples = audio.getChannelData(0);
    let peak = 0;
    for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
    if (peak < 0.003) throw new Error('没有检测到清晰声音，请检查麦克风后重录。');
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const str = (offset: number, text: string) => [...text].forEach((c, i) => view.setUint8(offset + i, c.charCodeAt(0)));
    str(0, 'RIFF'); view.setUint32(4, buffer.byteLength - 8, true); str(8, 'WAVE'); str(12, 'fmt ');
    view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
    view.setUint32(24, audio.sampleRate, true); view.setUint32(28, audio.sampleRate * 2, true);
    view.setUint16(32, 2, true); view.setUint16(34, 16, true); str(36, 'data'); view.setUint32(40, samples.length * 2, true);
    samples.forEach((sample, i) => view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, sample)) * (sample < 0 ? 32768 : 32767)), true));
    const wav = new Blob([buffer], { type: 'audio/wav' });
    return { bytes: Array.from(new Uint8Array(buffer)), url: URL.createObjectURL(wav), seconds: audio.duration };
  } finally { await context.close(); }
}

export default function SettingsVoice({ inputRecording = false }: { inputRecording?: boolean }) {
  const [step, setStep] = useState(0);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [device, setDevice] = useState('');
  const [clips, setClips] = useState<Partial<Record<'zh' | 'en', Clip>>>({});
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [name, setName] = useState('我的声音');
  const [error, setError] = useState('');
  const [saved, setSaved] = useState<Profile | null>(null);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [editingId, setEditingId] = useState('');
  const [editingName, setEditingName] = useState('');
  const [deletingId, setDeletingId] = useState('');
  const [profileBusy, setProfileBusy] = useState(false);
  const [profileMessage, setProfileMessage] = useState('');
  const evaluationRef = useRef<HTMLDivElement>(null);
  const stream = useRef<MediaStream>();
  const recorder = useRef<MediaRecorder>();
  const mounted = useRef(true);
  const urls = useRef<string[]>([]);
  const requesting = useRef(false);
  const lang = step === 2 ? 'en' : 'zh';
  const button = 'px-4 py-2 rounded-xl border border-brand/15 text-sm font-medium transition-colors disabled:opacity-40 focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand';
  const primary = `${button} bg-brand-deep text-white hover:bg-brand disabled:hover:bg-brand-deep`;
  useEffect(() => {
    mounted.current = true;
    const createdUrls = urls.current;
    invoke<Profile[]>('list_voice_references').then(p => { if (mounted.current) setProfiles(p); }).catch(e => { if (mounted.current) setError(`读取声音档案失败：${String(e)}`); });
    navigator.mediaDevices?.enumerateDevices().then(d => { if (mounted.current) setDevices(d.filter(x => x.kind === 'audioinput')); }).catch(() => {});
    return () => {
      mounted.current = false;
      if (recorder.current?.state === 'recording') { recorder.current.onstop = null; recorder.current.stop(); }
      stream.current?.getTracks().forEach(t => t.stop());
      createdUrls.forEach(URL.revokeObjectURL);
    };
  }, []);
  useEffect(() => {
    if (!recording) return;
    const timer = window.setInterval(() => setSeconds(s => s + 1), 1000);
    return () => window.clearInterval(timer);
  }, [recording]);
  useEffect(() => { if (recording && seconds >= 60) recorder.current?.stop(); }, [recording, seconds]);

  async function start() {
    if (requesting.current || inputRecording) return;
    requesting.current = true;
    setBusy(true); setError(''); setSeconds(0);
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') throw new Error('当前环境不支持录音，请在桌面客户端打开。');
      const media = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: device ? { exact: device } : undefined, channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
      if (!mounted.current) { media.getTracks().forEach(t => t.stop()); return; }
      stream.current = media;
      setDevices((await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput'));
      if (!mounted.current) { media.getTracks().forEach(t => t.stop()); return; }
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t));
      const capture = new MediaRecorder(media, mime ? { mimeType: mime } : undefined);
      recorder.current = capture;
      const chunks: BlobPart[] = [];
      capture.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      capture.onerror = () => { media.getTracks().forEach(t => t.stop()); if (mounted.current) { setRecording(false); setBusy(false); setError('录音中断，请重新录制。'); } };
      capture.onstop = async () => {
        media.getTracks().forEach(t => t.stop());
        if (!mounted.current) return;
        setRecording(false); setBusy(true);
        try {
          const clip = await toWav(new Blob(chunks, { type: capture.mimeType }));
          if (!mounted.current) { URL.revokeObjectURL(clip.url); return; }
          urls.current.push(clip.url);
          setClips(c => ({ ...c, [lang]: clip }));
        } catch (e) { if (mounted.current) setError(String(e)); }
        finally { if (mounted.current) setBusy(false); }
      };
      capture.start(); setRecording(true);
    } catch (e) {
      stream.current?.getTracks().forEach(t => t.stop());
      if (mounted.current) setError(`无法开始录音：${String(e)}。请检查系统麦克风权限。`);
    } finally { requesting.current = false; if (mounted.current) setBusy(false); }
  }
  async function save() {
    if (!clips.zh) return;
    setBusy(true); setError('');
    try {
      const result = await invoke<Profile>('save_voice_reference', { name, chinese: clips.zh.bytes, english: clips.en?.bytes ?? null, chineseText: passages.zh, englishText: clips.en ? passages.en : null });
      if (mounted.current) { setSaved(result); setProfiles(p => [...p, result]); setSelectedProfileId(result.id); }
    } catch (e) { if (mounted.current) setError(`保存失败，录音仍保留在本页，可重试：${String(e)}`); }
    finally { if (mounted.current) setBusy(false); }
  }
  function evaluate(profile: Profile) {
    setSelectedProfileId(profile.id);
    window.requestAnimationFrame(() => evaluationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
  }
  async function renameProfile() {
    if (!editingId || !editingName.trim() || profileBusy) return;
    setProfileBusy(true); setProfileMessage('');
    try {
      const updated = await invoke<Profile>('rename_voice_reference', { id: editingId, name: editingName });
      setProfiles(items => items.map(item => item.id === updated.id ? updated : item));
      setSaved(current => current?.id === updated.id ? updated : current);
      setEditingId(''); setProfileMessage('声音名称已更新');
    } catch (e) { setProfileMessage(`重命名失败：${String(e)}`); }
    finally { setProfileBusy(false); }
  }
  async function deleteProfile(id: string) {
    if (profileBusy) return;
    setProfileBusy(true); setProfileMessage('');
    try {
      await invoke('delete_voice_reference', { id });
      setProfiles(items => items.filter(item => item.id !== id));
      setSaved(current => current?.id === id ? null : current);
      if (selectedProfileId === id) setSelectedProfileId('');
      setDeletingId(''); setProfileMessage('录音已移入废纸篓');
    } catch (e) { setProfileMessage(`删除失败：${String(e)}`); }
    finally { setProfileBusy(false); }
  }
  return <section className="max-w-3xl mx-auto text-brand-deep pb-6">
    <header className="mb-5"><h2 className="text-xl font-semibold">创建我的声音</h2><p className="text-sm text-brand-deep mt-1">跟着读两小段，留下自然的声音。录音仅保存在本机，用于后续克隆评测。</p></header>
    <ol className="flex gap-2 mb-5 text-sm" aria-label="录音步骤">{['准备', '中文', '英文 · 可选', '回听保存'].map((label, i) => <li key={label} aria-current={step === i ? 'step' : undefined} className={`flex-1 border-b-2 pb-2 ${step === i ? 'border-brand font-semibold' : 'border-brand/10 text-brand-deep'}`}>{i + 1}. {label}</li>)}</ol>
    {inputRecording && <p className="mb-4 text-sm text-brand-deep">请先结束正在进行的语音输入，再开始参考录音。</p>}
    {error && <p role="alert" className="mb-4 p-3 rounded-xl bg-red-50 text-red-700 text-sm">{error}</p>}
    <div className="bg-white/70 border border-brand/10 rounded-2xl p-5 space-y-4">
    {saved ? <div role="status"><h3 className="font-semibold">参考录音已保存</h3><p className="text-sm mt-2">{saved.name} · 中文{saved.english_text ? ' + 英文' : ''}</p><button type="button" className={`${primary} mt-4`} onClick={() => evaluate(saved)}>用这份录音试听 <span aria-hidden="true">→</span></button></div> : <>
    {step === 0 && <><h3 className="font-semibold">先准备一个安静的环境</h3><p className="text-sm leading-7 text-brand/80">使用你自己的自然声音，离麦克风约一掌远。不要播放背景音乐。每段建议 20～40 秒，最长 60 秒。</p><label className="block text-sm">录音麦克风<select value={device} onChange={e => setDevice(e.target.value)} className="block mt-2 w-full rounded-xl border border-brand/15 bg-white p-3"><option value="">跟随系统默认麦克风</option>{devices.filter(d => d.deviceId && d.deviceId !== 'default').map((d, i) => <option key={d.deviceId} value={d.deviceId}>{d.label || `麦克风 ${i + 1}`}</option>)}</select></label><p className="text-[13px] text-brand-deep">点击“开始录音”后才会申请并使用麦克风。离开此页会丢弃未保存的录音。</p></>}
    {(step === 1 || step === 2) && <><div className="flex justify-between items-center"><h3 className="font-semibold">{lang === 'zh' ? '自然朗读下面的中文' : '再留一段英文声音'}</h3><span className="text-sm tabular-nums" role="status">{recording ? `正在录音 · ${seconds}s / 60s` : '建议 20～40 秒'}</span></div><p className="text-base leading-8 bg-brand/5 rounded-xl p-4">{passages[lang]}</p><p className="text-[13px] text-brand-deep">读错可以重录，不用刻意模仿播音。英文可以跳过。</p><div className="flex items-center gap-3">{recording ? <button className={`${button} bg-red-50 text-red-700`} onClick={() => { if (recorder.current?.state === 'recording') recorder.current.stop(); }}>结束录音</button> : <button className={primary} disabled={busy || inputRecording} onClick={start}>{busy ? '处理中…' : clips[lang] ? '重新录制' : '开始录音'}</button>}{clips[lang] && !recording && <span className="text-sm">已录 {Math.round(clips[lang]!.seconds)} 秒</span>}</div>{clips[lang] && !recording && <audio className="w-full h-10" controls src={clips[lang]!.url} />}</>}
    {step === 3 && <><h3 className="font-semibold">回听确认，再保存</h3><label className="block text-sm">声音名称<input value={name} maxLength={40} onChange={e => setName(e.target.value)} className="block w-full mt-2 p-3 border border-brand/15 rounded-xl bg-white" /></label>{(['zh', 'en'] as const).map(l => <div key={l} className="border-t border-brand/10 pt-3"><div className="flex justify-between text-sm mb-2"><span>{l === 'zh' ? '中文 · 必录' : '英文 · 可选'}{clips[l] ? ` · ${Math.round(clips[l]!.seconds)} 秒` : ' · 已跳过'}</span><button disabled={busy} className="underline" onClick={() => setStep(l === 'zh' ? 1 : 2)}>重录</button></div>{clips[l] && <audio controls src={clips[l]!.url} className="w-full h-10" />}</div>)}<p className="text-[13px] text-brand-deep">请确认声音清楚、没有其他人声。保存的是参考录音，不代表克隆已完成。</p></>}
    <footer className="flex justify-between border-t border-brand/10 pt-4 gap-3"><button className={button} disabled={step === 0 || recording || busy} onClick={() => { setError(''); setStep(s => s - 1); }}>上一步</button><div className="flex gap-2">{step === 2 && <button className={button} disabled={recording || busy} onClick={() => { setClips(c => ({ zh: c.zh })); setStep(3); setError(''); }}>跳过英文</button>}{step < 3 ? <button className={primary} disabled={recording || busy || (step === 1 && !clips.zh) || (step === 2 && !clips.en)} onClick={() => { setStep(s => s + 1); setError(''); }}>下一步</button> : <button className={primary} disabled={busy || !name.trim() || !clips.zh} onClick={save}>{busy ? '保存中…' : '保存参考录音'}</button>}</div></footer></>}
    </div>
    {profiles.length > 0 && <section className="mt-5 text-sm" aria-label="已保存的声音档案">
      <h3 className="font-medium mb-2">本机已保存 · {profiles.length}</h3>
      {profileMessage && <p role="status" className="mb-2 text-brand-deep">{profileMessage}</p>}
      <div className="space-y-2">{profiles.map(p => <div className={`rounded-xl border px-4 py-3 ${selectedProfileId === p.id ? 'border-brand/35 bg-brand/5' : 'border-brand/10 bg-white/60'}`} key={p.id}>
        {editingId === p.id ? <div className="flex flex-wrap gap-2 items-center"><input autoFocus aria-label="新的声音名称" maxLength={40} value={editingName} onChange={e => setEditingName(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') void renameProfile(); if (e.key === 'Escape') setEditingId(''); }} className="min-w-40 flex-1 rounded-lg border border-brand/20 bg-white px-3 py-2" /><button type="button" disabled={profileBusy || !editingName.trim()} className={primary} onClick={() => void renameProfile()}>保存</button><button type="button" className={button} onClick={() => setEditingId('')}>取消</button></div> : deletingId === p.id ? <div className="flex flex-wrap items-center gap-2"><p className="flex-1">将“{p.name}”录音移入废纸篓？</p><button type="button" disabled={profileBusy} className={`${button} border-red-200 text-red-700`} onClick={() => void deleteProfile(p.id)}>确认删除</button><button type="button" className={button} onClick={() => setDeletingId('')}>取消</button></div> : <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="min-w-0 flex-1 text-left rounded-lg focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand" onClick={() => evaluate(p)} aria-label={`使用${p.name}进行克隆评测`}><span className="block font-medium truncate">{p.name}</span><span className="block text-brand/70 mt-0.5">中文录音{p.english_text ? ' · 英文录音' : ''}</span></button>
          <button type="button" className="font-medium text-brand-deep" onClick={() => evaluate(p)}>克隆试听 <span aria-hidden="true">→</span></button>
          <button type="button" className="text-brand/80 hover:text-brand-deep" onClick={() => { setEditingId(p.id); setEditingName(p.name); setDeletingId(''); }}>重命名</button>
          <button type="button" className="text-red-700/80 hover:text-red-700" onClick={() => { setDeletingId(p.id); setEditingId(''); }}>删除</button>
        </div>}
      </div>)}</div>
    </section>}
    <div ref={evaluationRef} className="scroll-mt-6"><LocalVoicePrototypePanel profiles={profiles} selectedProfileId={selectedProfileId} /></div>
  </section>;
}
