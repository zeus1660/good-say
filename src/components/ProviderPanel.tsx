import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderWithConfig, GlobalModelConfig, AppConfig } from '../types';
import { getProviderList, saveProviderConfig } from '../services/llm';
import { loadConfig, saveConfig } from '../services/config';
import { createLogger } from '../services/log';
import ProviderConfigModal from './ProviderConfigModal';
import { useToast } from '@goodsay/ui';

const log = createLogger('ProviderPanel');

// Provider logo mapping (meta.id -> icon file name)
const PROVIDER_LOGO_MAP: Record<string, string> = {
  ollama: 'ollama.png',
  openai: 'openai.png',
  deepseek: 'deepseek.png',
  gemini: 'gemini.png',
  glm: 'zhipu.png',
  minimax: 'minimax.png',
  kimi: 'kimi.png',
  qwen: 'qwen.png',
  claude: 'anthropic.png',
  groq: 'groq.png',
  openrouter: 'openrouter.png',
  cerebras: 'cerebras.png',
  siliconflow: 'siliconflow.png',
  yi: 'yi.png',
  custom: 'custom.png',
};

// Get provider logo path
const getProviderLogo = (providerId: string): string | null => {
  const logoFile = PROVIDER_LOGO_MAP[providerId];
  if (logoFile) {
    return `/icons/${logoFile}`;
  }
  return null;
};

// Provider Select Dropdown Component
interface ProviderSelectDropdownProps {
  providers: ProviderWithConfig[];
  selectedId?: string;
  onSelect: (providerId: string) => void;
  onConfigure: (providerId: string) => void;
  t: (key: string) => string;
}

function ProviderSelectDropdown({ providers, selectedId, onSelect, onConfigure, t }: ProviderSelectDropdownProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const selected = providers.find(p => p.meta.id === selectedId) || null;

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const selectedLogo = selected ? getProviderLogo(selected.meta.id) : null;

  return (
    <div id="provider-select-dropdown" ref={containerRef} className="relative w-full md:w-[420px]">
      {/* Trigger button */}
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        className={`w-full flex items-center justify-between gap-3 px-3.5 py-2.5 rounded-xl border bg-white/60 backdrop-blur-xl transition-all duration-200 cursor-pointer ${
          open
            ? 'border-brand-mint ring-2 ring-brand-mint/30'
            : 'border-gray-100 hover:border-gray-200'
        }`}
      >
        <div className="flex items-center gap-3 flex-1 min-w-0">
          {selectedLogo ? (
            <img src={selectedLogo} alt={selected?.meta.label} className="w-5 h-5 object-contain flex-shrink-0" />
          ) : (
            <span className="w-5 h-5 rounded-full bg-white/70 flex items-center justify-center flex-shrink-0">
              <svg className="w-3 h-3 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M13 10V3L4 14h7v7l9-11h-7z" />
              </svg>
            </span>
          )}
          <span className="text-sm font-medium text-gray-800 truncate">
            {selected ? selected.meta.label : t('modelConfig.selectProvider')}
          </span>
          {selected?.instance?.enabled && (
            <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-emerald-50 text-emerald-600 border border-emerald-200 flex-shrink-0">
              {t('models.ready')}
            </span>
          )}
        </div>
        <svg
          className={`w-4 h-4 text-brand/60 flex-shrink-0 transition-transform duration-200 ${open ? 'rotate-180' : ''}`}
          fill="none"
          stroke="currentColor"
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 9l-7 7-7-7" />
        </svg>
      </button>

      {/* Dropdown panel */}
      {open && (
        <div className="absolute z-20 mt-2 w-full max-h-80 overflow-y-auto rounded-xl border border-brand-line/60 bg-brand-mint-soft/80 backdrop-blur-xl shadow-lg">
          {providers.map((provider) => {
            const isConfigured = provider.instance?.enabled ?? false;
            const isCurrent = provider.meta.id === selectedId;
            const logoPath = getProviderLogo(provider.meta.id);

            return (
              <div
                key={provider.meta.id}
                onClick={() => {
                  setOpen(false);
                  onSelect(provider.meta.id);
                }}
                className={`flex items-center justify-between gap-3 px-3.5 py-2.5 cursor-pointer transition-colors ${
                  isCurrent ? 'bg-white/70' : 'hover:bg-gray-100'
                } ${provider.meta.id !== providers[providers.length - 1]?.meta.id ? 'border-b border-gray-100' : ''}`}
              >
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  {logoPath && (
                    <img src={logoPath} alt={provider.meta.label} className="w-5 h-5 object-contain flex-shrink-0" />
                  )}
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-sm font-medium text-gray-800 truncate">{provider.meta.label}</span>
                      {isCurrent && (
                        <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-blue-50 text-blue-600 border border-blue-200 flex-shrink-0">
                          {t('models.currentUse')}
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-brand/70 truncate">{provider.meta.description}</p>
                  </div>
                </div>

                <div className="flex-shrink-0 flex items-center gap-2">
                  {isConfigured ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(false);
                        onConfigure(provider.meta.id);
                      }}
                      className="p-1.5 text-brand/60 hover:text-brand hover:bg-gray-100 rounded-lg transition-colors"
                      title={t('common.edit')}
                    >
                      <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
                      </svg>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setOpen(false);
                        onConfigure(provider.meta.id);
                      }}
                      className="px-2 py-1 text-xs font-medium text-brand bg-brand-bg border border-brand-line rounded-lg hover:bg-brand-line transition-colors flex-shrink-0"
                    >
                      {t('models.setup')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

interface ProviderPanelProps {
  /** Callback when config changes (e.g., provider selection) */
  onConfigChange?: (config: AppConfig) => void;
}

export default function ProviderPanel({ onConfigChange }: ProviderPanelProps) {
  const { t } = useTranslation();
  const { showToast } = useToast();
  const [providers, setProviders] = useState<ProviderWithConfig[]>([]);
  const [globalModelConfig, setGlobalModelConfig] = useState<GlobalModelConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedProvider, setSelectedProvider] = useState<ProviderWithConfig | null>(null);
  const [showProviderModal, setShowProviderModal] = useState(false);

  // Load providers and global config
  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      try {
        const [providerResult, configResult] = await Promise.all([
          getProviderList(),
          loadConfig(),
        ]);
        setProviders(providerResult);
        setGlobalModelConfig(configResult.globalModelConfig || null);
        log.info(`Loaded ${providerResult.length} providers, current provider: ${configResult.globalModelConfig?.llm?.providerId}`);
      } catch (err) {
        log.error(`Failed to load providers: ${err}`);
      } finally {
        setLoading(false);
      }
    };
    loadData();
  }, []);

  // Handle provider selection - check if configured first
  const handleProviderSelect = async (providerId: string) => {
    const provider = providers.find(p => p.meta.id === providerId);

    // If provider is not configured, open config modal instead
    if (!provider?.instance?.enabled) {
      handleProviderConfigure(providerId);
      return;
    }

    // Provider is configured - set as active provider
    try {
      const config = await loadConfig();
      const model = provider?.instance?.defaultModel || '';

      const newConfig = {
        ...config,
        globalModelConfig: {
          ...config.globalModelConfig,
          llm: {
            ...config.globalModelConfig.llm,
            providerId,
            model,
          },
        },
      };
      await saveConfig(newConfig);
      setGlobalModelConfig(newConfig.globalModelConfig);
      // Notify parent component
      onConfigChange?.(newConfig);

      showToast({
        type: 'success',
        title: t('modelConfig.providerSelected'),
        description: provider?.meta.label || providerId,
      });
    } catch (err) {
      log.error(`Failed to select provider: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
      });
    }
  };

  // Open config modal
  const handleProviderConfigure = (providerId: string) => {
    const provider = providers.find((p) => p.meta.id === providerId);
    if (provider) {
      setSelectedProvider(provider);
      setShowProviderModal(true);
    }
  };

  if (loading) {
    return (
      <div className="min-h-[400px] flex items-center justify-center">
        <div className="text-brand/70">{t('models.loading')}</div>
      </div>
    );
  }

  return (
    <div className="min-h-[400px] space-y-6">
      {/* Page Header */}
      <div className="mb-6">
        <h1 className="text-xl font-semibold text-brand-deep mb-2">{t('modelConfig.llmProvidersTitle')}</h1>
        <p className="text-sm text-brand/80">{t('modelConfig.llmProvidersSubtitle')}</p>
      </div>

      {/* Provider List */}
      <div>
        <ProviderSelectDropdown
          providers={providers.filter((provider) => provider.meta.id !== 'siliconflow')}
          selectedId={globalModelConfig?.llm?.providerId}
          onSelect={handleProviderSelect}
          onConfigure={handleProviderConfigure}
          t={t}
        />
      </div>

      {/* Provider Config Modal */}
      {showProviderModal && selectedProvider && (
        <ProviderConfigModal
          provider={selectedProvider}
          onClose={() => {
            setShowProviderModal(false);
            setSelectedProvider(null);
          }}
          onSave={async (providerId, instance) => {
            await saveProviderConfig(providerId, instance);
            const list = await getProviderList();
            setProviders(list);
            setShowProviderModal(false);
            setSelectedProvider(null);
            // Update global config with the new provider and its default model
            const config = await loadConfig();
            const newConfig = {
              ...config,
              globalModelConfig: {
                ...config.globalModelConfig,
                llm: {
                  ...config.globalModelConfig.llm,
                  providerId,
                  model: instance.defaultModel || '',
                },
              },
            };
            await saveConfig(newConfig);
            setGlobalModelConfig(newConfig.globalModelConfig);
            // Notify parent component
            onConfigChange?.(newConfig);
            showToast({
              type: 'success',
              title: t('modelConfig.providerSaved'),
              description: selectedProvider.meta.label,
            });
          }}
        />
      )}
    </div>
  );
}
