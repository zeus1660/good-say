/**
 * 多音频源输入源选择组件
 *
 * 会议/同传模式支持三种输入源：
 * - 仅麦克风（现有 cpal 采集）
 * - 仅系统声音（ScreenCaptureKit 采集电脑播放的音频：网课、会议、视频等）
 * - 麦克风 + 系统声音（并行采集，加权混音）
 *
 * 混合模式下可调混音权重（系统声 / 麦克风）。
 * 系统声音需要 macOS「屏幕录制」权限，未授权时展示引导文案。
 */
import { useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { createLogger } from '../../services/log';
import {
  getInputSource,
  setInputSource,
  setMixWeights,
  getSystemAudioPermissionState,
  type InputSourceMode,
} from '../../services/audio';

const log = createLogger('InputSourceSelector');

interface InputSourceSelectorProps {
  /** 紧凑模式（用于会议面板顶部工具栏），默认 false */
  compact?: boolean;
  /** 供会议页在输入源切换完成前暂缓启动录音。 */
  onSavingChange?: (saving: boolean) => void;
  /** 输入源读取成功或用户重新选定后，才允许会议启动。 */
  onReadyChange?: (ready: boolean) => void;
}

const SOURCE_OPTIONS: { value: InputSourceMode; label: string; desc: string }[] = [
  { value: 'mic', label: '仅麦克风', desc: '只采集麦克风声音' },
  { value: 'system', label: '仅系统声音', desc: '只采集电脑播放的音频（网课/会议/视频）' },
  { value: 'mixed', label: '麦克风+系统声音', desc: '两者混合，可调混音权重' },
];

export default function InputSourceSelector({ compact = false, onSavingChange, onReadyChange }: InputSourceSelectorProps) {
  const [source, setSource] = useState<InputSourceMode>('mic');
  const [systemWeight, setSystemWeight] = useState(0.7);
  const [micWeight, setMicWeight] = useState(0.3);
  const [permGranted, setPermGranted] = useState(false);
  const [permSupported, setPermSupported] = useState(true);
  const [saving, setSaving] = useState(false);
  const [ready, setReady] = useState(false);
  const [sourceError, setSourceError] = useState('');
  const [permHintDismissed, setPermHintDismissed] = useState(false);
  const [outputKind, setOutputKind] = useState('unknown');
  const [earHintDismissed, setEarHintDismissed] = useState(false);
  const sourceChangeGeneration = useRef(0);

  useEffect(() => {
    let cancelled = false;
    const generation = sourceChangeGeneration.current;
    (async () => {
      try {
        const src = await getInputSource();
        if (cancelled || generation !== sourceChangeGeneration.current) return;
        setSource(src);
        setReady(true);
        onReadyChange?.(true);
      } catch (err) {
        log.warn(`读取输入源状态失败: ${err}`);
        if (!cancelled && generation === sourceChangeGeneration.current) setSourceError('无法读取输入源，请重新选择后再开始同传');
      }
      try {
        const perm = await getSystemAudioPermissionState();
        if (!cancelled) {
          setPermGranted(perm.granted);
          setPermSupported(perm.supported);
        }
      } catch (err) {
        log.warn(`读取系统声音权限失败: ${err}`);
      }
      // 查询输出设备类型（扬声器/耳机），用于外放回授提示
      try {
        const kind = await invoke<string>('get_audio_output_kind');
        if (!cancelled) setOutputKind(kind);
      } catch (err) {
        log.warn(`查询输出设备失败: ${err}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onReadyChange]);

  /** 切换输入源 */
  async function handleSourceChange(value: InputSourceMode) {
    if (saving || (ready && value === source)) return;
    sourceChangeGeneration.current += 1;
    setSourceError('');
    setSaving(true);
    onSavingChange?.(true);
    try {
      await setInputSource(value);
      setSource(value);
      setReady(true);
      onReadyChange?.(true);
      // 切到系统/混合模式时刷新一次权限状态（首次使用会触发授权）
      if (value !== 'mic') {
        try {
          const perm = await getSystemAudioPermissionState();
          setPermGranted(perm.granted);
          setPermSupported(perm.supported);
        } catch (err) {
          log.warn(`刷新系统声音权限失败: ${err}`);
        }
      }
    } catch (err) {
      log.error(`切换输入源失败: ${err}`);
      setReady(false);
      onReadyChange?.(false);
      setSourceError('输入源切换失败，请重试');
    } finally {
      setSaving(false);
      onSavingChange?.(false);
    }
  }

  /** 调整混音权重（系统声滑块，麦克风自动互补） */
  async function handleSystemWeightChange(v: number) {
    const sys = Math.round(v * 100) / 100;
    const mic = Math.round((1 - v) * 100) / 100;
    setSystemWeight(sys);
    setMicWeight(mic);
    try {
      await setMixWeights(sys, mic);
    } catch (err) {
      log.error(`设置混音权重失败: ${err}`);
    }
  }

  const needsPermission = source !== 'mic' && !permGranted && permSupported;
  // 使用系统/混合输入源时，若输出设备是扬声器外放，提示佩戴耳机避免回授干扰
  const showEarHint = source !== 'mic' && outputKind === 'speaker' && !earHintDismissed;

  /** 打开系统设置中的屏幕录制权限页 */
  async function openScreenCaptureSettings() {
    try {
      await invoke('open_screen_capture_settings');
    } catch (err) {
      log.error(`打开屏幕录制设置失败: ${err}`);
    }
  }

  if (compact) {
    return (
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2">
          <label className="text-xs text-brand/70">输入源</label>
          <div className="relative shrink-0">
            <select
              value={source}
              disabled={saving}
              onChange={(e) => handleSourceChange(e.target.value as InputSourceMode)}
              className="appearance-none px-6 py-1 text-xs text-brand bg-white/70 border border-gray-200 rounded-lg max-w-[200px] focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent disabled:opacity-50 disabled:cursor-not-allowed transition-all duration-200"
            >
              {SOURCE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>{opt.label}</option>
              ))}
            </select>
            <svg className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 w-3 h-3 text-brand/40" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
            </svg>
          </div>
          {source === 'mixed' && (
            <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
              <span className="text-xs text-brand/60 whitespace-nowrap">系统 {Math.round(systemWeight * 100)}%</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={systemWeight}
                onChange={(e) => handleSystemWeightChange(Number(e.target.value))}
                className="w-20 accent-[var(--brand-mint)]"
              />
              <span className="text-xs text-brand/60 whitespace-nowrap">麦克风 {Math.round(micWeight * 100)}%</span>
            </div>
          )}
        </div>
        {!ready && !sourceError && <p className="text-xs text-brand/60">正在读取输入源…</p>}
        {sourceError && <div className="flex items-center gap-2"><p role="alert" className="text-xs text-red-600">{sourceError}</p>{!ready && <button type="button" className="text-xs text-brand underline" onClick={() => void handleSourceChange(source)}>重试</button>}</div>}
        {needsPermission && !permHintDismissed && (
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 bg-amber-50 border border-amber-200 rounded-md px-2.5 py-1.5">
            <span className="text-xs text-amber-800">系统声音采集需「屏幕录制」权限</span>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => openScreenCaptureSettings()}
                className="px-2.5 py-0.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 transition-colors"
              >
                去授权
              </button>
              <button
                type="button"
                onClick={() => setPermHintDismissed(true)}
                className="px-2.5 py-0.5 text-xs text-brand/70 bg-white border border-gray-200 rounded-md hover:bg-gray-100 transition-colors"
              >
                暂不提醒
              </button>
            </div>
          </div>
        )}
        {showEarHint && (
          <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1 bg-blue-50 border border-blue-200 rounded-md px-2.5 py-1.5">
            <span className="text-xs text-blue-800">检测到扬声器外放，麦克风易受回声干扰，建议佩戴耳机</span>
            <button
              type="button"
              onClick={() => setEarHintDismissed(true)}
              className="px-2.5 py-0.5 text-xs text-brand/70 bg-white border border-gray-200 rounded-md hover:bg-gray-100 transition-colors shrink-0"
            >
              暂不提醒
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="mt-4 p-4 bg-white/60 backdrop-blur-xl rounded-xl">
      {!compact && (
        <h3 className="text-sm font-medium text-gray-800 mb-3">输入源</h3>
      )}
      {!ready && !sourceError && <p className="mb-2 text-xs text-brand/60">正在读取输入源…</p>}
      {sourceError && <div className="mb-2 flex items-center gap-2"><p role="alert" className="text-xs text-red-600">{sourceError}</p>{!ready && <button type="button" className="text-xs text-brand underline" onClick={() => void handleSourceChange(source)}>重试</button>}</div>}
      <div className={`space-y-2 ${compact ? 'flex items-center gap-2 flex-wrap' : ''}`}>
        {SOURCE_OPTIONS.map((opt) => (
          <label
            key={opt.value}
            className={`flex items-center rounded-lg cursor-pointer transition-all duration-200 ${
              compact ? 'px-2 py-1' : 'p-3 border border-gray-100'
            } ${
              source === opt.value
                ? 'bg-brand-mint-soft border-brand-mint/60'
                : 'bg-white/60 hover:bg-gray-100'
            }`}
          >
            <input
              type="radio"
              name="input-source"
              value={opt.value}
              checked={source === opt.value}
              onChange={() => handleSourceChange(opt.value)}
              disabled={saving}
              className="sr-only"
            />
            <div className={`w-4 h-4 rounded-full border-2 flex items-center justify-center mr-2 transition-colors ${
              source === opt.value ? 'border-brand-mint' : 'border-gray-200'
            }`}>
              {source === opt.value && <div className="w-2 h-2 rounded-full bg-brand-mint"></div>}
            </div>
            <div className="flex-1">
              <p className={`font-medium ${compact ? 'text-xs' : 'text-sm'} text-gray-800`}>
                {opt.label}
              </p>
              {!compact && <p className="text-xs text-brand/70 mt-0.5">{opt.desc}</p>}
            </div>
          </label>
        ))}
      </div>

      {/* 混合模式权重滑块 */}
      {source === 'mixed' && (
        <div className="mt-3 p-3 bg-white/70 rounded-lg border border-brand-mint/40">
          <div className="flex items-center justify-between text-xs text-gray-700 mb-1">
            <span>系统声音 {Math.round(systemWeight * 100)}%</span>
            <span>麦克风 {Math.round(micWeight * 100)}%</span>
          </div>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={systemWeight}
            onChange={(e) => handleSystemWeightChange(Number(e.target.value))}
            className="w-full accent-[var(--brand-mint)]"
          />
        </div>
      )}

      {/* 系统声音权限提示 */}
      {needsPermission && !permHintDismissed && (
        <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-lg">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-amber-800">
              系统声音采集需要「屏幕录制」权限，采集当前不可用
            </span>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => openScreenCaptureSettings()}
                className="px-3 py-1 text-xs font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors"
              >
                去授权
              </button>
              <button
                type="button"
                onClick={() => setPermHintDismissed(true)}
                className="px-3 py-1 text-xs text-brand/70 bg-white border border-gray-200 rounded-lg hover:bg-gray-100 transition-colors"
              >
                暂不提醒
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 扬声器外放回授提示 */}
      {showEarHint && (
        <div className="mt-3 p-3 bg-blue-50 border border-blue-200 rounded-lg">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-blue-800">
              检测到扬声器外放，麦克风收音易受回声干扰，建议佩戴耳机
            </span>
            <button
              type="button"
              onClick={() => setEarHintDismissed(true)}
              className="px-3 py-1 text-xs text-brand/70 bg-white border border-gray-200 rounded-lg hover:bg-gray-100 transition-colors shrink-0"
            >
              暂不提醒
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
