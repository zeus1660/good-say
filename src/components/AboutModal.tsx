import { useEffect, useCallback, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useBrandConfig } from '../hooks/useBrand';
import { fetchAboutConfig, readAboutCache, DEFAULT_ABOUT_CONFIG, type AboutConfig } from '../services/about';
import { getCurrentVersion } from '../services/updater';

interface AboutModalProps {
  /** Whether the modal is open */
  isOpen: boolean;
  /** Callback to close the modal */
  onClose: () => void;
}

export default function AboutModal({ isOpen, onClose }: AboutModalProps) {
  const { t } = useTranslation();
  const { brand } = useBrandConfig();
  const [about, setAbout] = useState<AboutConfig | null>(null);
  const [version, setVersion] = useState('');

  // 打开弹窗时：先同步读本地缓存作首屏（无缓存保持 null），再异步拉取远程配置覆盖
  useEffect(() => {
    if (!isOpen) return;
    let alive = true;
    setAbout(readAboutCache());
    fetchAboutConfig().then((cfg) => {
      if (alive && cfg) setAbout(cfg);
    });
    // 版本号始终用本地值，不从服务端下发
    getCurrentVersion().then((v) => {
      if (alive) setVersion(v);
    });
    return () => {
      alive = false;
    };
  }, [isOpen]);

  // Handle keyboard shortcuts
  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // 版本号：服务端下发 appVersion 优先，未下发/失败回退本地版本
  const displayVersion = about?.appVersion?.trim() || version || '';

  // 官网地址：优先服务端关于配置，回退品牌配置
  const website = about ? about.website : brand.website;

  // Open website（为空时不显示入口）
  const openWebsite = useCallback(() => {
    if (website) {
      window.open(website, '_blank');
    }
  }, [website]);

  // Copy email to clipboard
  const copyEmail = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(about?.email ?? 'liu5xin@139.com');
    } catch (err) {
      console.error('Failed to copy email:', err);
    }
  }, [about?.email]);

  // Don't render if closed
  if (!isOpen) return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* Backdrop */}
      <div
        className="absolute inset-0 bg-black/50 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal */}
      <div className="relative w-full max-w-2xl mx-4 bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-2xl overflow-hidden animate-slide-in border border-brand-line/60">
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-100">
          <h2 className="text-base font-semibold text-gray-800">
            {t('about.title')}
          </h2>
          <button
            onClick={onClose}
            className="p-2 text-brand/60 hover:text-brand hover:bg-gray-100 rounded-lg transition-colors"
          >
            <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
            </svg>
          </button>
        </div>

        {/* Content */}
        <div className="px-6 py-5 space-y-5">
          {/* Author Section */}
          <div className="flex items-center gap-4">
            <div className="w-9 h-9 rounded-full bg-gradient-to-br from-gray-100 to-gray-200 flex items-center justify-center">
              <svg className="w-4 h-4 text-brand/80" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-semibold text-gray-800">
                {about ? about.author : t('about.author')}
              </p>
              <p className="text-sm text-brand/70 truncate">
                {about ? about.email : t('about.email')}
              </p>
            </div>
            <button
              onClick={copyEmail}
              className="p-2 text-brand/60 hover:text-brand hover:bg-gray-100 rounded-lg transition-colors"
              title="复制邮箱"
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" />
              </svg>
            </button>
          </div>

          {/* Divider */}
          <div className="h-px bg-white/70" />

          {/* Project Description */}
          <div>
            <p className="text-xs text-brand/60 mb-2">{t('about.project')}</p>
            <p className="text-sm font-semibold text-gray-800">
              {about ? about.appName : DEFAULT_ABOUT_CONFIG.appName}
            </p>
            <p className="text-sm text-brand/80 mt-1">
              {about ? about.description : DEFAULT_ABOUT_CONFIG.description}
            </p>
          </div>

          {/* Divider */}
          <div className="h-px bg-white/70" />

          {/* Website Link（优先远程关于配置，回退品牌配置；为空时隐藏） */}
          {website && (
          <button
            onClick={openWebsite}
            className="w-full flex items-center gap-3 px-4 py-3 bg-white/60 backdrop-blur-xl hover:bg-gray-100 rounded-xl transition-colors group"
          >
            <svg className="w-5 h-5 text-brand/80" fill="currentColor" viewBox="0 0 24 24">
              <path
                fillRule="evenodd"
                clipRule="evenodd"
                d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0112 6.844c.85.004 1.705.115 2.504.337 1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.019 10.019 0 0022 12.017C22 6.484 17.522 2 12 2z"
              />
            </svg>
            <span className="text-sm font-medium text-brand/80 group-hover:text-brand">
              {website}
            </span>
            <svg className="w-4 h-4 text-brand/60 ml-auto group-hover:text-brand group-hover:translate-x-0.5 transition-all" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
            </svg>
          </button>
          )}

          {/* Divider */}
          <div className="h-px bg-white/70" />

          {/* Acknowledgments */}
          <div>
            <p className="text-xs text-brand/60 mb-2">{t('about.acknowledgments')}</p>
            <div className="flex flex-wrap gap-2">
              {(about ? about.acknowledgements : DEFAULT_ABOUT_CONFIG.acknowledgements).map((ack, i) => (
                <span
                  key={ack}
                  className={
                    i === 0
                      ? 'inline-flex px-3 py-1.5 bg-teal-50 rounded-lg text-xs font-medium text-teal-700'
                      : 'inline-flex px-3 py-1.5 bg-white/70 rounded-lg text-xs font-medium text-brand/80'
                  }
                >
                  {ack}
                </span>
              ))}
            </div>
            <p className="text-xs text-brand/60 mt-2">{about ? about.attribution : DEFAULT_ABOUT_CONFIG.attribution}</p>
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-3 bg-white/60 backdrop-blur-xl border-t border-gray-100">
          <div className="flex items-center justify-center gap-2">
            <p className="text-xs text-brand/60">
              &copy; {new Date().getFullYear()} {about ? about.copyright : '妙话·GoodSay'}
            </p>
            {displayVersion && displayVersion !== 'unknown' && (
              <span className="text-xs text-brand/40">· v{displayVersion}</span>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body
  );
}