import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.userAgent);
const SHORTCUT_LABEL = IS_MAC ? '⌘⇧M' : 'Ctrl+Shift+M';

type OnboardingNav = 'meeting' | 'provider' | 'models';
type StepKey = 'asr' | 'welcome' | 'provider' | 'done' | 'usage' | 'report';

interface MeetingOnboardingProps {
  visible: boolean;
  asrMissing: boolean;
  llmConfigured: boolean;
  currentNav: string;
  onJump: (nav: OnboardingNav) => void;
  /** 完成/跳过：写入 meetingTutorialCompleted=true 后关闭 */
  onComplete: () => void;
}

interface HighlightRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

/**
 * 同传翻译新手引导（MeetingOnboarding）
 * - 自研轻量引导，不使用 driver.js
 * - 步骤：ASR 未下载提示 -> 欢迎+LLM未配置 -> 跳 AI 服务页配置 -> 配置完成返回 -> 同传要点 -> 报告与快捷键
 * - 仅在 LLM 未配置、且引导未完成时由 App.tsx 触发挂载
 */
export default function MeetingOnboarding({
  visible,
  asrMissing,
  llmConfigured,
  currentNav,
  onJump,
  onComplete,
}: MeetingOnboardingProps) {
  const { t } = useTranslation();
  const [stepIndex, setStepIndex] = useState(0);
  const [configDoneSeen, setConfigDoneSeen] = useState(false);
  const [highlight, setHighlight] = useState<HighlightRect | null>(null);

  const prevLlmConfigured = useRef(llmConfigured);
  // 引导过程中 LLM 由未配置变为已配置（用户在 AI 服务页完成保存），记录一次并展示「配置完成」步骤
  useEffect(() => {
    if (llmConfigured && !prevLlmConfigured.current) {
      setConfigDoneSeen(true);
    }
    prevLlmConfigured.current = llmConfigured;
  }, [llmConfigured]);

  const steps = useMemo<StepKey[]>(() => {
    const list: StepKey[] = [];
    if (asrMissing) list.push('asr');
    if (!llmConfigured) {
      list.push('welcome');
      list.push('provider');
    } else if (configDoneSeen) {
      list.push('done');
    }
    list.push('usage');
    list.push('report');
    return list;
  }, [asrMissing, llmConfigured, configDoneSeen]);

  // 步骤列表变化（如配置完成后移除 welcome/provider、插入 done）时回到第一个步骤
  useEffect(() => {
    setStepIndex(0);
  }, [steps.length, configDoneSeen]);

  // 重新打开时回到第一步并清理高亮
  useEffect(() => {
    if (visible) {
      setStepIndex(0);
    } else {
      setHighlight(null);
    }
  }, [visible]);

  const currentStep = steps[Math.min(stepIndex, steps.length - 1)] ?? 'usage';

  // provider 步骤：跳转到 AI 服务页后，rAF 延迟等待页面渲染完成再高亮「选择AI服务商」下拉；目标不可见时退化为纯步骤卡片
  useEffect(() => {
    if (!visible) return;
    let raf = 0;
    raf = requestAnimationFrame(() => {
      if (currentStep !== 'provider' || currentNav !== 'provider') {
        setHighlight(null);
        return;
      }
      const el = document.getElementById('provider-select-dropdown');
      if (el && el.offsetParent !== null) {
        const r = el.getBoundingClientRect();
        setHighlight({ top: r.top, left: r.left, width: r.width, height: r.height });
      } else {
        setHighlight(null);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [visible, currentStep, currentNav]);

  if (!visible) return null;

  const isFirst = stepIndex === 0;
  const isLast = stepIndex === steps.length - 1;

  const primaryLabel = (() => {
    if (currentStep === 'asr') return t('onboarding.meeting.goModels');
    if (currentStep === 'welcome') return t('onboarding.meeting.goProvider');
    if (currentStep === 'provider') return t('onboarding.meeting.next');
    if (currentStep === 'done') return t('onboarding.meeting.backMeeting');
    return isLast ? t('onboarding.meeting.done') : t('onboarding.meeting.next');
  })();

  const handlePrimary = () => {
    if (currentStep === 'asr') {
      onJump('models');
      setStepIndex((i) => i + 1);
      return;
    }
    if (currentStep === 'welcome') {
      onJump('provider');
      setStepIndex((i) => i + 1);
      return;
    }
    if (currentStep === 'provider') {
      // 即使未完成配置也允许继续查看后续说明（顶部提示条/重进引导兜底）
      setStepIndex((i) => i + 1);
      return;
    }
    if (currentStep === 'done') {
      onJump('meeting');
      setStepIndex((i) => i + 1);
      return;
    }
    if (isLast) {
      onComplete();
      return;
    }
    setStepIndex((i) => i + 1);
  };

  const titleKey = (() => {
    switch (currentStep) {
      case 'asr':
        return 'onboarding.meeting.asrTitle';
      case 'welcome':
        return 'onboarding.meeting.welcomeTitle';
      case 'provider':
        return 'onboarding.meeting.providerTitle';
      case 'done':
        return 'onboarding.meeting.doneTitle';
      case 'usage':
        return 'onboarding.meeting.usageTitle';
      case 'report':
        return 'onboarding.meeting.reportTitle';
    }
  })();

  const descKey = (() => {
    switch (currentStep) {
      case 'asr':
        return 'onboarding.meeting.asrDesc';
      case 'welcome':
        return 'onboarding.meeting.welcomeDesc';
      case 'provider':
        return 'onboarding.meeting.providerDesc';
      case 'done':
        return 'onboarding.meeting.doneDesc';
      case 'usage':
        return 'onboarding.meeting.usageDesc';
      case 'report':
        return 'onboarding.meeting.reportDesc';
    }
  })();

  return (
    <>
      {/* 半透明遮罩 */}
      <div className="fixed inset-0 z-[70] bg-black/30 backdrop-blur-[2px]" />

      {/* 高亮框：AI 服务页「选择AI服务商」下拉 */}
      {highlight && (
        <div
          className="fixed z-[71] pointer-events-none rounded-xl border-2 border-brand-mint bg-brand-mint/10 shadow-[0_0_0_4px_rgba(255,255,255,0.6)]"
          style={{ top: highlight.top - 6, left: highlight.left - 6, width: highlight.width + 12, height: highlight.height + 12 }}
        />
      )}

      {/* 步骤卡片 */}
      <div className="fixed left-1/2 top-[46%] -translate-x-1/2 -translate-y-1/2 z-[71] w-[400px] max-w-[90vw] bg-white/60 backdrop-blur-xl border border-gray-200 rounded-2xl shadow-xl p-6">
        <div className="flex items-start justify-between mb-1">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-brand/60">
              {t('onboarding.meeting.progress', { current: stepIndex + 1, total: steps.length })}
            </span>
          </div>
          <button
            type="button"
            onClick={onComplete}
            className="text-brand/40 hover:text-brand/80 text-sm leading-none px-1"
            title={t('onboarding.meeting.close')}
          >
            ✕
          </button>
        </div>

        <h2 className="text-lg font-semibold text-brand-deep mb-2">{t(titleKey!)}</h2>
        <p className="text-sm text-brand/80 leading-relaxed whitespace-pre-line mb-4">{t(descKey!)}</p>

        {currentStep === 'provider' && (
          <ol className="list-decimal list-inside space-y-1.5 text-sm text-brand/80 mb-4">
            <li>{t('onboarding.meeting.providerStep1')}</li>
            <li>{t('onboarding.meeting.providerStep2')}</li>
            <li>{t('onboarding.meeting.providerStep3')}</li>
            <li>{t('onboarding.meeting.providerStep4')}</li>
          </ol>
        )}

        {currentStep === 'report' && (
          <p className="text-xs text-brand/60 mb-4">{t('onboarding.meeting.shortcutNote', { shortcut: SHORTCUT_LABEL })}</p>
        )}

        <div className="flex items-center justify-end gap-2">
          {!isFirst && (
            <button
              type="button"
              onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
              className="px-3 py-2 text-sm text-brand/60 hover:text-brand rounded-lg"
            >
              {t('onboarding.meeting.prev')}
            </button>
          )}
          <button
            type="button"
            onClick={onComplete}
            className="px-3 py-2 text-sm text-brand/60 hover:text-brand rounded-lg"
          >
            {t('onboarding.meeting.skip')}
          </button>
          <button
            type="button"
            onClick={handlePrimary}
            className="px-4 py-2 text-sm font-semibold bg-brand-mint/15 text-brand-deep rounded-lg hover:bg-brand-mint/40 transition-colors"
          >
            {primaryLabel}
          </button>
        </div>
      </div>
    </>
  );
}
