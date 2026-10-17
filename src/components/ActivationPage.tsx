// src/components/ActivationPage.tsx
// 激活页：应用未激活时仅此页面可访问。
// 输入「激活码 + 申请人邮箱」向激活服务器验证，成功后由父组件放行进入主界面。
// 视觉沿用官网深绿品牌色（#164e38 / #1f6b4c / #10b981），中文文案，无 emoji。

import { useState } from 'react';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { ActivationState } from '../services/activation';
import { normalizeCode, normalizeEmail, activateOnline } from '../services/activation';

interface ActivationPageProps {
  /** 当前设备 ID（由 Rust 侧生成并持久化） */
  deviceId: string;
  /** 应用显示名（品牌配置） */
  appName: string;
  /** 激活成功回调：父组件负责持久化激活态并放行 */
  onActivated: (state: ActivationState) => void | Promise<void>;
  /** 进入试用模式回调（点击"暂不激活，先试用"） */
  onTrial?: () => void | Promise<void>;
  /** 是否因试用次数耗尽而进入激活页（顶部显示提示） */
  isQuotaExhausted?: boolean;
  /** 嵌入模式提示文案（如设置页内嵌时显示当前试用状态） */
  trialNotice?: string;
  /** 嵌入模式：不占满全屏，用于设置页内嵌展示 */
  embedded?: boolean;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function ActivationPage({ deviceId, appName, onActivated, onTrial, isQuotaExhausted, trialNotice, embedded }: ActivationPageProps) {
  const [code, setCode] = useState('');
  const [email, setEmail] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState(false);

  const canSubmit = !submitting && !success && code.trim() !== '' && email.trim() !== '';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit) return;

    const normalizedCode = normalizeCode(code);
    const normalizedEmail = normalizeEmail(email);

    if (!normalizedCode) {
      setError('请输入激活码');
      return;
    }
    if (!normalizedEmail) {
      setError('请输入申请人邮箱');
      return;
    }
    if (!EMAIL_RE.test(normalizedEmail)) {
      setError('邮箱格式不正确，请检查后重试');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const result = await activateOnline(normalizedCode, normalizedEmail, deviceId);
      if (result.ok) {
        setSuccess(true);
        await onActivated({
          code: normalizedCode,
          email: normalizedEmail,
          device_id: deviceId,
          activated_at: new Date().toISOString(),
          token: result.token || '',
          expires_at: result.expires_at || '',
        });
      } else {
        setError(result.message || '激活失败，请检查激活码与邮箱后重试');
      }
    } catch (err) {
      // 网络层 / 解析层错误（来自 Rust 命令的 Err 分支）
      setError(err instanceof Error ? err.message : '无法连接激活服务器，请检查网络后重试。');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className={embedded ? 'w-full flex items-center justify-center' : 'h-screen flex items-center justify-center overflow-hidden bg-gradient-to-br from-brand via-brand-deep to-brand select-none'}>
      {!embedded && (
        <>
          {/* 背景装饰：柔和光斑 */}
          <div className="absolute top-[-6rem] right-[-4rem] w-[20rem] h-[20rem] rounded-full bg-brand-mint/20 blur-3xl" />
          <div className="absolute bottom-[-6rem] left-[-4rem] w-[18rem] h-[18rem] rounded-full bg-brand-mint/10 blur-3xl" />
        </>
      )}

      <div className="relative w-[420px] max-w-[92vw]">
        <div className="bg-white/60 backdrop-blur-xl border border-gray-1000 rounded-2xl backdrop-blur-sm shadow-xl p-10">
          {/* 标题区 */}
          <div className="flex flex-col items-center mb-8">
            <img src="/logo.png" alt={appName} className="w-14 h-14 rounded-xl mb-4 object-contain" />
            <h1 className="text-xl font-semibold tracking-tight text-brand">{appName}</h1>
            <p className="mt-2 text-sm text-brand/70">输入激活码与申请人邮箱，完成激活后开始使用</p>
          </div>

          {isQuotaExhausted && (
            <div className="mb-5 p-3 rounded-xl bg-brand-mint-soft border border-brand-mint/40 text-brand-deep text-sm text-center font-medium">
              试用次数已用完，请激活后继续使用
            </div>
          )}
          {trialNotice && !isQuotaExhausted && (
            <div className="mb-5 p-3 rounded-xl bg-brand-mint-soft border border-brand-mint/40 text-brand-deep text-sm text-center font-medium">
              {trialNotice}
            </div>
          )}

          <form onSubmit={handleSubmit} className="space-y-5">
            {/* 激活码 */}
            <div>
              <label htmlFor="activation-code" className="block text-sm font-medium text-brand/90 mb-1.5">
                激活码
              </label>
              <input
                id="activation-code"
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="XXXX-XXXX-XXXX-XXXX"
                autoComplete="off"
                spellCheck={false}
                className="w-full px-4 py-3 bg-white/70 border border-gray-1000 rounded-xl font-mono tracking-wider text-brand placeholder:text-brand/50 focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent transition-all duration-200"
              />
            </div>

            {/* 申请人邮箱 */}
            <div>
              <label htmlFor="activation-email" className="block text-sm font-medium text-brand/90 mb-1.5">
                申请人邮箱
              </label>
              <input
                id="activation-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="name@example.com"
                autoComplete="off"
                spellCheck={false}
                className="w-full px-4 py-3 bg-white/70 border border-gray-1000 rounded-xl text-brand placeholder:text-brand/50 focus:outline-none focus:ring-2 focus:ring-brand-mint focus:border-transparent transition-all duration-200"
              />
            </div>

            {/* 错误 / 成功提示 */}
            {error && (
              <div className="text-sm text-red-200 bg-red-500/15 border border-red-400/30 rounded-xl px-4 py-2.5">
                {error}
              </div>
            )}
            {success && (
              <div className="text-sm text-brand-deep bg-brand-mint-soft border border-brand-line rounded-xl px-4 py-2.5">
                激活成功，正在进入应用…
              </div>
            )}

            {/* 提交按钮 */}
            <button
              type="submit"
              disabled={!canSubmit}
              className="w-full py-3 rounded-xl bg-brand-mint-soft text-brand-deep font-medium text-sm hover:bg-brand-mint/70 active:scale-[0.98] transition-all duration-200 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {submitting ? '正在验证…' : '激活并进入应用'}
            </button>
          </form>

          {onTrial && !isQuotaExhausted && (
            <button
              type="button"
              onClick={async () => { await onTrial(); }}
              className="w-full mt-3 py-3 rounded-xl border border-brand-mint/30 text-brand bg-white/70 hover:bg-white/80 font-medium text-sm transition-all duration-200"
            >
              暂不激活，先试用
            </button>
          )}

          <button
            type="button"
            onClick={() => { openUrl('https://www.good-say.com/apply/').catch(() => {}); }}
            className="w-full mt-4 py-3 rounded-xl bg-brand-mint-soft text-brand-deep font-medium text-sm hover:bg-brand-mint/70 active:scale-[0.98] transition-all duration-200"
          >
            <span className="block">还没有激活码？申请密钥</span>
            <span className="block mt-0.5 text-xs font-normal opacity-75">内测期间在线申请，审核通过后发放至邮箱</span>
          </button>

          <p className="mt-6 text-xs text-brand/60 text-center leading-relaxed">
            激活码由官方发放，请与申请人邮箱配套使用。
            <br />
            如有疑问，请联系官方支持获取帮助。
          </p>
        </div>
      </div>
    </div>
  );
}
