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
import { useEffect, useState } from 'react';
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
}

const SOURCE_OPTIONS: { value: InputSourceMode; label: string; desc: string }[] = [
  { value: 'mic', label: '仅麦克风', desc: '只采集麦克风声音' },
  { value: 'system', label: '仅系统声音', desc: '只采集电脑播放的音频（网课/会议/视频）' },
  { value: 'mixed', label: '麦克风+系统声音', desc: '两者混合，可调混音权重' },
];

export default function InputSourceSelector({ compact = false }: InputSourceSelectorProps) {
  const [source, setSource] = useState<InputSourceMode>('mic');
  const [systemWeight, setSystemWeight] = useState(0.7);
  const [micWeight, setMicWeight] = useState(0.3);
  const [permGranted, setPermGranted] = useState(false);
  const [permSupported, setPermSupported] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [src, perm] = await Promise.all([
          getInputSource(),
          getSystemAudioPermissionState(),
        ]);
        if (cancelled) return;
        setSource(src);
        setPermGranted(perm.granted);
        setPermSupported(perm.supported);
      } catch (err) {
        log.warn(`读取输入源状态失败: ${err}`);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  /** 切换输入源 */
  async function handleSourceChange(value: InputSourceMode) {
    if (value === source) return;
    setSaving(true);
    try {
      await setInputSource(value);
      setSource(value);
      // 切到系统/混合模式时刷新一次权限状态（首次使用会触发授权）
      if (value !== 'mic') {
        const perm = await getSystemAudioPermissionState();
        setPermGranted(perm.granted);
        setPermSupported(perm.supported);
      }
    } catch (err) {
      log.error(`切换输入源失败: ${err}`);
    } finally {
      setSaving(false);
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

  return (
    <div className={compact ? '' : 'mt-4 p-4 bg-white/60 backdrop-blur-xl rounded-xl'}>
      {!compact && (
        <h3 className="text-sm font-medium text-gray-800 mb-3">输入源</h3>
      )}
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
      {needsPermission && (
        <div className="mt-3 p-3 bg-amber-50 border border-amber-200 rounded-lg text-xs text-amber-800">
          系统声音采集需要「屏幕录制」权限。请前往
          <span className="font-medium"> 系统设置 → 隐私与安全性 → 屏幕录制 </span>
          勾选本应用，然后重试。
        </div>
      )}
    </div>
  );
}
