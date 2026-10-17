import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Model, BackendType } from '../types';
import type { AsrModelWithStatus, QuantVariant, ModelPreset } from '../services/config';
import type { DownloadProgress } from '../services/downloader';
import { QUANT_LABELS } from '../services/config';
import { sortAsrModels } from './AsrModelSelectModal';

// Recommended models for different languages
const ZH_RECOMMENDED_MODELS: Set<string> = new Set([
  'Qwen3-ASR-1.7B',
  'qwen3-asr-1.7b',
  'sensevoice-small',
  'SenseVoice-Small',
]);

const EN_RECOMMENDED_MODELS: Set<string> = new Set([
  'parakeet-unified-en-0.6b',
  'Parakeet-Unified-EN-0.6B',
  'cohere-transcribe-03-2026',
  'Cohere-Transcribe-03-2026',
]);

// ASR model descriptions i18n mapping
// Maps model ID (lowercase) to i18n key
const ASR_MODEL_DESCRIPTIONS: Record<string, string> = {
  'whisper-tiny': 'models.descriptions.whisperTiny',
  'whisper-base': 'models.descriptions.whisperBase',
  'whisper-small': 'models.descriptions.whisperSmall',
  'whisper-medium': 'models.descriptions.whisperMedium',
  'whisper-large': 'models.descriptions.whisperLarge',
  'whisper-large-v3-turbo': 'models.descriptions.whisperTurbo',
  'sensevoice-small': 'models.descriptions.sensevoiceSmall',
  'parakeet-tdt-0.6b-v3': 'models.descriptions.parakeetV3',
  'qwen3-asr-1.7b': 'models.descriptions.qwen3Asr17',
  'qwen3-asr-1.7b-q5_k_m': 'models.descriptions.Qwen3-ASR-1.7B-Q5_K_M',
  'cohere-transcribe-03-2026': 'models.descriptions.cohere-transcribe-03-2026-Q5_K_M',
  'cohere-transcribe-03-2026-q5_k_m': 'models.descriptions.cohere-transcribe-03-2026-Q5_K_M',
  'nemotron-3.5-asr-streaming-0.6b': 'models.descriptions.nemotron-3.5-asr-streaming-0.6b-Q5_K_M',
  'nemotron-3.5-asr-streaming-0.6b-q5_k_m': 'models.descriptions.nemotron-3.5-asr-streaming-0.6b-Q5_K_M',
  'parakeet-tdt-0.6b-v3-q5_k_m': 'models.descriptions.parakeet-tdt-0.6b-v3-Q5_K_M',
  'parakeet-unified-en-0.6b': 'models.descriptions.parakeet-unified-en-0.6b-Q5_K_M',
  'parakeet-unified-en-0.6b-q5_k_m': 'models.descriptions.parakeet-unified-en-0.6b-Q5_K_M',
  'whisper-large-v3-turbo-q5_k_m': 'models.descriptions.whisper-large-v3-turbo-Q5_K_M',
};

// Get i18n description for a model
function getModelDescription(modelId: string, fallback: string | undefined, t: (key: string) => string): string | undefined {
  const lowerId = modelId.toLowerCase();
  const i18nKey = ASR_MODEL_DESCRIPTIONS[lowerId];
  if (i18nKey) {
    return t(i18nKey);
  }
  // Try base ID without quant suffix
  const baseId = lowerId.split('-q')[0];
  const baseI18nKey = ASR_MODEL_DESCRIPTIONS[baseId];
  if (baseI18nKey) {
    return t(baseI18nKey);
  }
  return fallback;
}

// ASR model logo mapping
const ASR_MODEL_LOGO_MAP: Record<string, string> = {
  'whisper': 'openai.png',
  'ggml-': 'openai.png',
  'qwen': 'qwen.png',
  'nemotron': 'nvidia.svg',
  'parakeet': 'nvidia.svg',
  'sensevoice': 'qwen.png',
  'moonshine': 'custom.png',
  'cohere': 'cohere-logo.svg',
};

// Get ASR model logo path based on model preset
// 优先使用服务端下发的品牌 logo（完整 URL 或内置图标文件名），无则按 model id 前缀匹配内置图标
const getAsrModelLogo = (preset: ModelPreset): string => {
  if (preset.logo) {
    if (/^https?:\/\//i.test(preset.logo)) {
      return preset.logo;
    }
    return `/icons/${preset.logo}`;
  }
  const lowerModelId = (preset.id || '').toLowerCase();
  for (const [prefix, logoFile] of Object.entries(ASR_MODEL_LOGO_MAP)) {
    if (lowerModelId.startsWith(prefix.toLowerCase())) {
      return `/icons/${logoFile}`;
    }
  }
  return '/icons/custom.png';
};

// Helper function to format bytes
const formatBytes = (bytes: number): string => {
  if (bytes >= 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)}GB`;
  } else if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(0)}MB`;
  } else {
    return `${(bytes / 1024).toFixed(0)}KB`;
  }
};

// Get model size (formatted: GB for >= 1GB, MB for < 1GB)
function getModelSize(model: AsrModelWithStatus): string {
  if (model.sizeMb) {
    const mb = model.sizeMb;
    if (mb >= 1024) {
      return `${(mb / 1024).toFixed(1)}GB`;
    }
    return `${mb}MB`;
  }
  if (model.preset.size) {
    const sizeStr = model.preset.size.toUpperCase();
    if (sizeStr.includes('GB') || sizeStr.includes('MB')) {
      return model.preset.size;
    }
  }
  return '';
}

// Score bar component for model quality metrics
const ScoreBar = ({ label, score, color = 'blue' }: { label: string; score: number; color?: 'blue' | 'green' }) => (
  <div className="flex items-center gap-2">
    <span className="text-[11px] text-brand/60 w-10 flex-shrink-0 text-right">{label}</span>
    <div className="flex-1 h-1.5 bg-white/80 rounded-full overflow-hidden min-w-[72px]">
      <div
        className={`h-full rounded-full ${color === 'blue' ? 'bg-teal-600' : 'bg-amber-300'}`}
        style={{ width: `${(score || 0) * 100}%` }}
      />
    </div>
  </div>
);

// Icons
const DownloadIcon = ({ className = 'w-5 h-5' }: { className?: string }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
  </svg>
);

const CheckIcon = ({ className = 'w-5 h-5' }: { className?: string }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
  </svg>
);

/**
 * Get the default quantization for a model
 * Priority:
 * 1. User's preferred quantization (if downloaded)
 * 2. Recommended quantization (isRecommended: true)
 * 3. First downloaded quantization
 * 4. First quantization in the list
 */
export function getDefaultQuant(
  model: AsrModelWithStatus,
  modelQuantPrefs?: Record<string, string>
): { quant: string; isDownloaded: boolean } | null {
  const quantVariants = model.quantVariants || [];
  const downloadedQuants = model.downloadedQuants || model.preset.downloadedQuants || [];

  if (quantVariants.length === 0) {
    // No quantization variants (e.g., ONNX models)
    return { quant: '', isDownloaded: model.downloaded };
  }

  // Helper: case-insensitive quant match (scan derives "Q8_0", catalog may carry "q8_0")
  const hasDownloadedQuant = (quant: string) =>
    downloadedQuants.some(q => q.toUpperCase() === quant.toUpperCase());

  // 1. Check for user's preferred quantization (if downloaded)
  const modelId = model.preset.id;
  const userPrefQuant = modelQuantPrefs?.[modelId];
  if (userPrefQuant) {
    const isDownloaded = hasDownloadedQuant(userPrefQuant);
    if (isDownloaded) {
      return { quant: userPrefQuant, isDownloaded: true };
    }
  }

  // 2. Check for recommended quantization
  const recommended = quantVariants.find(v => v.isRecommended);
  if (recommended) {
    const isDownloaded = hasDownloadedQuant(recommended.quant);
    return { quant: recommended.quant, isDownloaded };
  }

  // 3. Check for first downloaded quantization
  for (const downloadedQuant of downloadedQuants) {
    const variant = quantVariants.find(v => v.quant.toUpperCase() === downloadedQuant.toUpperCase());
    if (variant) {
      return { quant: variant.quant, isDownloaded: true };
    }
  }

  // 4. Fall back to first quantization
  const first = quantVariants[0];
  return { quant: first.quant, isDownloaded: false };
}

export interface AsrModelListProps {
  /** ASR model list with status */
  models: AsrModelWithStatus[];
  /** Download states for models */
  downloadStates?: Record<string, { downloading: boolean; progress?: DownloadProgress }>;
  /** Callback to start downloading a model */
  onDownload?: (model: Model) => void;
  /** Callback to cancel a model download */
  onDownloadCancel?: (modelId: string) => void;
  /** Current language for recommendation */
  currentLanguage: string;
  /** User's quantization preferences for each model */
  modelQuantPrefs?: Record<string, string>;
  /** Callback when user selects a quantization version */
  onQuantPrefChange?: (modelId: string, quant: string) => void | Promise<void>;
  /** Currently selected model ID (may include quantization suffix) - optional */
  selectedModelId?: string;
  /** Callback when a model is selected - optional */
  onSelect?: (modelId: string) => void;
  /** Callback when modal is closed after selection - optional */
  onClose?: () => void;
  /** Layout mode: single column, grid, or accordion */
  layout?: 'single' | 'grid' | 'accordion';
}

/**
 * ASR Model List Component
 *
 * Renders a list of ASR model cards with support for:
 * - Model download status display
 * - Quantization version selection
 * - Progress indicators for downloads
 * - Language-based model recommendations
 * - Optional selection functionality
 */
export default function AsrModelList({
  models,
  downloadStates,
  onDownload,
  onDownloadCancel,
  currentLanguage,
  modelQuantPrefs,
  onQuantPrefChange,
  selectedModelId,
  onSelect,
  onClose,
  layout = 'single',
}: AsrModelListProps) {
  const { t } = useTranslation();

  // State for expanded quant panel - only one at a time
  const [expandedModelId, setExpandedModelId] = useState<string | null>(null);

  // State for search/filter query (matches model name or model ID)
  const [searchQuery, setSearchQuery] = useState('');

  // Toggle quant panel expansion
  const toggleExpand = (modelId: string) => {
    setExpandedModelId(prev => prev === modelId ? null : modelId);
  };

  // Get recommendation badge based on language
  const shouldShowRecommendation = (modelId: string): boolean => {
    const isZhLanguage = currentLanguage.startsWith('zh');
    if (isZhLanguage) {
      return ZH_RECOMMENDED_MODELS.has(modelId);
    } else {
      return EN_RECOMMENDED_MODELS.has(modelId);
    }
  };

  // Sort models: downloaded first, recommended first, then alphabetically
  const sortedModels = sortAsrModels(models, currentLanguage);

  // Filter models by search query: match model name or model ID (case-insensitive)
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const filteredModels = normalizedQuery
    ? sortedModels.filter((model) => {
        const name = (model.preset.name || '').toLowerCase();
        const id = (model.preset.id || '').toLowerCase();
        return name.includes(normalizedQuery) || id.includes(normalizedQuery);
      })
    : sortedModels;

  // Check if a model is the currently selected one
  const isModelSelected = (model: AsrModelWithStatus): boolean => {
    if (!selectedModelId) return false;
    const modelId = model.preset.id;
    return selectedModelId === modelId || selectedModelId.startsWith(modelId + '-');
  };

  // Get the selected quantization from selectedModelId
  const getSelectedQuant = (model: AsrModelWithStatus): string | undefined => {
    if (!selectedModelId || !isModelSelected(model)) return undefined;
    if (selectedModelId.startsWith(model.preset.id + '-')) {
      return selectedModelId.slice(model.preset.id.length + 1);
    }
    return undefined;
  };

  // Helper function to start downloading a model variant
  const startDownload = (model: AsrModelWithStatus, quant?: string) => {
    if (!onDownload) return;

    const quantVariants = model.quantVariants || [];
    const variant = quant ? quantVariants.find(v => v.quant === quant) : undefined;

    // Build model object for download
    const modelForDownload: Model = {
      id: quant ? `${model.preset.id}-${quant}` : model.preset.id,
      name: model.preset.name,
      backend: (model.preset.backend || 'Whisper') as BackendType,
      size: model.preset.size || '',
      downloaded: model.downloaded,
      downloadUrls: variant
        ? model.preset.downloadUrls.map(url => ({
            ...url,
            url: url.url.substring(0, url.url.lastIndexOf('/') + 1) + variant.filename,
          }))
        : model.preset.downloadUrls,
      sourceUrls: model.preset.sourceUrls,
      languages: model.preset.languages || [],
      modelType: 'asr',
    };

    onDownload(modelForDownload);
  };

  // Handle card click (select model) - only when selection is enabled
  const handleCardClick = async (model: AsrModelWithStatus) => {
    if (!onSelect) return;

    const isSelected = isModelSelected(model);

    // If already selected, just close the modal (if in modal mode)
    if (isSelected) {
      onClose?.();
      return;
    }

    // Get default quantization (respecting user preference)
    const defaultQuantInfo = getDefaultQuant(model, modelQuantPrefs);

    // Check if default quant is downloaded
    if (defaultQuantInfo?.isDownloaded) {
      // Save quantization preference before selecting
      if (defaultQuantInfo.quant && onQuantPrefChange) {
        await onQuantPrefChange(model.preset.id, defaultQuantInfo.quant);
      }
      // Select the model
      const selectId = defaultQuantInfo.quant
        ? `${model.preset.id}-${defaultQuantInfo.quant}`
        : model.preset.id;
      onSelect(selectId);
      onClose?.();
    } else {
      // Start downloading directly and save preference
      if (defaultQuantInfo?.quant && onQuantPrefChange) {
        await onQuantPrefChange(model.preset.id, defaultQuantInfo.quant);
      }
      startDownload(model, defaultQuantInfo?.quant || '');
    }
  };

  // Handle clicking the right side tag (expand/collapse)
  const handleTagClick = (e: React.MouseEvent, model: AsrModelWithStatus) => {
    e.stopPropagation();
    const quantVariants = model.quantVariants || [];
    if (quantVariants.length > 1) {
      toggleExpand(model.preset.id);
    }
  };

  // Handle selecting a quantization variant
  const handleQuantSelect = async (model: AsrModelWithStatus, quant: string, isDownloaded: boolean) => {
    console.log(`[DEBUG handleQuantSelect] model=${model.preset.id}, quant=${quant}, isDownloaded=${isDownloaded}`);
    if (isDownloaded && onSelect) {
      // Save quantization preference before selecting
      if (onQuantPrefChange) {
        console.log(`[DEBUG handleQuantSelect] Calling onQuantPrefChange(${model.preset.id}, ${quant})`);
        await onQuantPrefChange(model.preset.id, quant);
        console.log(`[DEBUG handleQuantSelect] onQuantPrefChange completed`);
      }
      // Select the model
      const selectId = `${model.preset.id}-${quant}`;
      onSelect(selectId);
      // Close modal if in modal mode
      onClose?.();
      // Collapse the panel
      setExpandedModelId(null);
    } else {
      // Save quantization preference for future use
      if (onQuantPrefChange) {
        console.log(`[DEBUG handleQuantSelect] Calling onQuantPrefChange(${model.preset.id}, ${quant})`);
        await onQuantPrefChange(model.preset.id, quant);
        console.log(`[DEBUG handleQuantSelect] onQuantPrefChange completed`);
      }
      // Start downloading directly and collapse the panel
      startDownload(model, quant);
      setExpandedModelId(null);
    }
  };

  // Container class based on layout
  const containerClass = layout === 'grid'
    ? 'grid grid-cols-1 md:grid-cols-2 gap-3'
    : layout === 'accordion'
      ? 'space-y-1.5'
      : 'space-y-2';

  // Accordion (bar-style) layout flag
  const isAccordion = layout === 'accordion';

  return (
    <div className="w-full">
      {/* Search / filter bar: match by model name or model ID */}
      {models.length > 0 && (
        <div className="relative mb-2.5">
          <svg
            className="absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-brand/40"
            fill="none" stroke="currentColor" viewBox="0 0 24 24"
          >
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-4.35-4.35M17 10.5a6.5 6.5 0 11-13 0 6.5 6.5 0 0113 0z" />
          </svg>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('models.searchPlaceholder')}
            className="w-full pl-8 pr-8 py-1.5 text-xs rounded-lg border border-brand-line/60 bg-white/70 backdrop-blur-xl focus:outline-none focus:border-brand-mint/60 focus:bg-white/90 transition-colors"
          />
          {searchQuery && (
            <button
              onClick={() => setSearchQuery('')}
              className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 flex items-center justify-center text-brand/40 hover:text-brand/70"
              aria-label={t('models.searchClear')}
            >
              <svg className="w-3 h-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </button>
          )}
        </div>
      )}

      {/* Empty state: no model matches the current search query */}
      {models.length > 0 && filteredModels.length === 0 && (
        <div className="py-8 text-center text-xs text-gray-400">
          {t('models.searchEmpty')}
        </div>
      )}

      <div className={containerClass}>
      {filteredModels.map((model) => {
        const quantVariants = model.quantVariants || [];
        const downloadedQuants = model.downloadedQuants || model.preset.downloadedQuants || [];
        const hasMultipleQuantVariants = quantVariants.length > 1;

        // Check if any quantization version is downloading
        const isDownloading = quantVariants.some(
          v => downloadStates?.[`${model.preset.id}-${v.quant}`]?.downloading
        ) || (downloadStates?.[model.preset.id]?.downloading ?? false);

        // Get current download progress (if any)
        const downloadProgress = quantVariants
          .map(v => downloadStates?.[`${model.preset.id}-${v.quant}`]?.progress)
          .find(p => p !== undefined) || downloadStates?.[model.preset.id]?.progress;

        const isExpanded = expandedModelId === model.preset.id;
        const showRecommendation = shouldShowRecommendation(model.preset.id);
        const logoPath = getAsrModelLogo(model.preset);

        // Check if this model is selected
        const isSelected = isModelSelected(model);
        const selectedQuant = getSelectedQuant(model);

        // Get default quantization (respecting user preference)
        const defaultQuantInfo = getDefaultQuant(model, modelQuantPrefs);
        console.log(`[DEBUG] Model: ${model.preset.id}, modelQuantPrefs:`, JSON.stringify(modelQuantPrefs), 'defaultQuantInfo:', JSON.stringify(defaultQuantInfo));
        const defaultQuantLabel = defaultQuantInfo?.quant && QUANT_LABELS[defaultQuantInfo.quant]
          ? t(`models.quantLabels.${QUANT_LABELS[defaultQuantInfo.quant]}`)
          : defaultQuantInfo?.quant || '';

        // Download status indicator: green dot = downloaded, gray dot = not downloaded
        const isDefaultQuantDownloaded = defaultQuantInfo?.isDownloaded ?? model.downloaded;

        // Determine if the card can select model (only when selection is enabled)
        const canSelect = !!onSelect;

        // Determine if the card can expand (accordion bar layout: every row shows an arrow,
        // clicking expands detail area with size / description / quant variants / download)
        const canExpand = true;

        // ============ Accordion (bar-style) layout ============
        if (isAccordion) {
          return (
            <div
              key={model.preset.id}
              className={`relative rounded-xl border transition-all duration-200 overflow-hidden ${
                isSelected
                  ? 'border-brand-mint bg-brand-mint/15'
                  : 'border-brand-line/60 bg-white/60 backdrop-blur-xl hover:border-brand-mint/40'
              }`}
            >
              {/* Progress background */}
              {isDownloading && (
                <div className="absolute inset-0 overflow-hidden rounded-xl">
                  <div
                    className="absolute inset-y-0 left-0 bg-gradient-to-r from-brand-mint/20 to-brand-mint/10 transition-all duration-300 ease-out"
                    style={{ width: `${downloadProgress?.percentage ?? 0}%` }}
                  />
                  <div className="absolute inset-y-0 left-0 right-0 bg-gradient-to-r from-transparent via-white/20 to-transparent animate-shimmer" />
                </div>
              )}

              {/* Header row: click to expand / collapse */}
              <div
                className="relative flex items-center justify-between gap-3 px-4 py-3 cursor-pointer z-10"
                onClick={() => toggleExpand(model.preset.id)}
              >
                {/* Left: logo + name + recommendation badge */}
                <div className="flex items-center gap-2.5 min-w-0">
                  {logoPath && (
                    <img src={logoPath} alt={model.preset.name} className="w-6 h-6 object-contain flex-shrink-0" />
                  )}
                  <span className="font-semibold text-brand text-sm truncate">{model.preset.name}</span>
                  {showRecommendation && (
                    <span className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-emerald-500 text-gray-800 shrink-0">
                      {t('models.recommended')}
                    </span>
                  )}
                </div>

                {/* Right: status indicator + expand arrow */}
                <div className="flex items-center gap-2 shrink-0">
                  {isDownloading ? (
                    <div className="flex items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                      <span className="text-xs font-medium text-blue-600">{downloadProgress?.percentage || 0}%</span>
                      {onDownloadCancel && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            quantVariants.forEach((v: QuantVariant) => {
                              onDownloadCancel(`${model.preset.id}-${v.quant}`);
                            });
                            onDownloadCancel(model.preset.id);
                          }}
                          className="px-1.5 py-0.5 text-[10px] font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded transition-colors"
                        >
                          {t('models.cancel')}
                        </button>
                      )}
                    </div>
                  ) : isSelected ? (
                    <div className="flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded bg-white/70">
                      <CheckIcon className="w-3.5 h-3.5 text-emerald-600" />
                      {selectedQuant && (
                        <span className="text-brand/80">
                          {QUANT_LABELS[selectedQuant] ? t(`models.quantLabels.${QUANT_LABELS[selectedQuant]}`) : selectedQuant}
                        </span>
                      )}
                    </div>
                  ) : hasMultipleQuantVariants ? (
                    <div className="flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium rounded bg-white/70">
                      <span className={`w-1.5 h-1.5 rounded-full ${isDefaultQuantDownloaded ? 'bg-emerald-500' : 'bg-brand-mint-soft/40'}`} />
                      <span className="text-brand/80">{defaultQuantLabel}</span>
                    </div>
                  ) : isDefaultQuantDownloaded ? (
                    <div className="flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium rounded bg-white/70">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span className="text-brand/80">{defaultQuantLabel || t('models.downloaded')}</span>
                    </div>
                  ) : (
                    <div className="flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded bg-white/70">
                      <DownloadIcon className="w-3.5 h-3.5 text-brand/70" />
                      <span className="text-gray-600">{t('models.notDownloaded')}</span>
                    </div>
                  )}
                  {canExpand && (
                    <span className="text-brand/50 text-xs">{isExpanded ? '▲' : '▼'}</span>
                  )}
                </div>
              </div>

              {/* Expanded detail area */}
              {isExpanded && (
                <div className="relative border-t border-brand-line/40 px-4 py-3 z-10" onClick={(e) => e.stopPropagation()}>
                  <div className="flex items-center gap-2 mb-1">
                    {getModelSize(model) && (
                      <span className="text-xs text-gray-500">{getModelSize(model)}</span>
                    )}
                    <span className="text-[11px] text-gray-400">
                      {model.preset.supportsStreaming ? t('models.scenario.streaming') : t('models.scenario.nonStreaming')}
                    </span>
                  </div>

                  {getModelDescription(model.preset.id, model.preset.description, t) && (
                    <p className="text-xs text-gray-400 mb-1">
                      {getModelDescription(model.preset.id, model.preset.description, t)}
                    </p>
                  )}

                  {(model.preset.accuracyScore !== undefined || model.preset.speedScore !== undefined) && (
                    <div className="flex items-center gap-4 mb-2">
                      {model.preset.accuracyScore !== undefined && (
                        <ScoreBar label={t('models.accuracy')} score={model.preset.accuracyScore} color="blue" />
                      )}
                      {model.preset.speedScore !== undefined && (
                        <ScoreBar label={t('models.speed')} score={model.preset.speedScore} color="green" />
                      )}
                    </div>
                  )}

                  {model.preset.sourceUrls && model.preset.sourceUrls.length > 0 && (
                    <div className="flex items-center gap-1.5 mb-2">
                      <span className="text-[11px] text-gray-400">{t('models.source')}:</span>
                      <div className="flex items-center gap-2">
                        {model.preset.sourceUrls.map((source) => (
                          <a
                            key={source.url}
                            href={source.url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-0.5 text-[11px] text-teal-600 hover:text-teal-700 hover:underline"
                          >
                            {source.name}
                            <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M7 17L17 7M7 7h10v10" />
                            </svg>
                          </a>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Quantization variants */}
                  <div className="text-[11px] text-gray-500 mb-1">{t('models.quantVersions')}:</div>
                  <div className="space-y-1">
                    {quantVariants.map((variant: QuantVariant) => {
                      const isDownloadedVariant = downloadedQuants.some(q => q.toUpperCase() === variant.quant.toUpperCase());
                      const isSelectedVariant = selectedQuant === variant.quant;
                      return (
                        <div
                          key={variant.quant}
                          className={`relative flex items-center justify-between px-2 py-1.5 rounded text-xs transition-colors ${
                            isDownloadedVariant
                              ? isSelectedVariant
                                ? 'bg-brand-mint/20 border border-brand-mint/40'
                                : 'bg-white/70 hover:bg-white/80 cursor-pointer'
                              : 'hover:bg-gray-100'
                          }`}
                          onClick={isDownloadedVariant && !isSelectedVariant && onSelect ? () => {
                            handleQuantSelect(model, variant.quant, true);
                          } : !isDownloadedVariant ? () => {
                            handleQuantSelect(model, variant.quant, false);
                          } : undefined}
                        >
                          <div className="relative flex items-center gap-1.5 z-10">
                            <span className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${
                              isSelectedVariant
                                ? 'border-brand-mint bg-brand-mint'
                                : isDownloadedVariant
                                  ? 'border-white/30'
                                  : 'border-gray-200'
                            }`}>
                              {isSelectedVariant && (
                                <span className="w-1.5 h-1.5 rounded-full bg-white" />
                              )}
                            </span>
                            <span className="font-medium text-brand/90">
                              {QUANT_LABELS[variant.quant]
                                ? t(`models.quantLabels.${QUANT_LABELS[variant.quant]}`)
                                : variant.quant}
                            </span>
                            {variant.isRecommended && (
                              <span className="px-1 py-0.5 text-[10px] font-medium bg-emerald-500 text-gray-800 rounded">
                                {t('models.recommended')}
                              </span>
                            )}
                          </div>
                          <div className="relative flex items-center gap-2 z-10">
                            <span className="text-gray-400 text-[11px]">{formatBytes(variant.sizeBytes)}</span>
                            {isDownloadedVariant ? (
                              isSelectedVariant ? (
                                <span className="text-blue-600 font-medium text-[10px]">{t('models.currentUse')}</span>
                              ) : (
                                <span className="text-[10px] text-gray-400">{t('models.downloaded')}</span>
                              )
                            ) : (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleQuantSelect(model, variant.quant, false);
                                }}
                                className="px-1.5 py-0.5 text-[10px] font-medium text-blue-600 hover:bg-blue-50 rounded transition-colors"
                              >
                                {t('models.download')}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {downloadedQuants.length > 0 && (
                    <div className="mt-1.5 text-[10px] text-gray-400">
                      {t('models.downloadedCount')}: {downloadedQuants.length}
                    </div>
                  )}

                  {/* Bottom action: quick select (default quant downloaded) or download default */}
                  {isSelected ? (
                    <div className="mt-2 text-center text-[10px] text-gray-400">{t('models.currentUse')}</div>
                  ) : onSelect && isDefaultQuantDownloaded ? (
                    <button
                      onClick={() => {
                        if (defaultQuantInfo?.quant && onQuantPrefChange) {
                          void onQuantPrefChange(model.preset.id, defaultQuantInfo.quant);
                        }
                        const selectId = defaultQuantInfo?.quant
                          ? `${model.preset.id}-${defaultQuantInfo.quant}`
                          : model.preset.id;
                        onSelect(selectId);
                        onClose?.();
                        setExpandedModelId(null);
                      }}
                      className="mt-2 w-full px-3 py-1.5 text-xs font-medium text-brand border border-brand-line/60 bg-white/70 rounded-lg hover:bg-brand-mint/10"
                    >
                      {t('models.select')}（{defaultQuantLabel || t('models.downloaded')}）
                    </button>
                  ) : !onSelect && isDefaultQuantDownloaded ? (
                    <div className="mt-2 text-center text-[10px] text-gray-400">{t('models.downloaded')}</div>
                  ) : (
                    <button
                      onClick={() => {
                        if (defaultQuantInfo?.quant && onQuantPrefChange) {
                          void onQuantPrefChange(model.preset.id, defaultQuantInfo.quant);
                        }
                        startDownload(model, defaultQuantInfo?.quant || '');
                      }}
                      className="mt-2 w-full px-3 py-1.5 text-xs font-medium text-blue-600 border border-brand-line/60 bg-white/70 rounded-lg hover:bg-blue-50"
                    >
                      {t('models.download')}（{defaultQuantLabel || t('models.default')}）
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        }

        return (
          <div
            key={model.preset.id}
            onClick={() => canSelect && handleCardClick(model)}
            className={`relative rounded-xl border transition-all duration-200 ${
              canSelect || canExpand ? 'cursor-pointer' : ''
            } ${
              isSelected
                ? 'border-brand-mint bg-brand-mint/15'
                : 'border-gray-1000 bg-white/60 backdrop-blur-xl hover:border-white/30'
            }`}
          >
            {/* Progress background */}
            {isDownloading && (
              <div className="absolute inset-0 overflow-hidden rounded-xl">
                <div
                  className="absolute inset-y-0 left-0 bg-gradient-to-r from-brand-mint/20 to-brand-mint/10 transition-all duration-300 ease-out"
                  style={{ width: `${downloadProgress?.percentage ?? 0}%` }}
                />
                <div className="absolute inset-y-0 left-0 right-0 bg-gradient-to-r from-transparent via-white/20 to-transparent animate-shimmer" />
              </div>
            )}

            <div className="relative px-4 py-3 z-10">
              {/* 第一行: Logo + 模型名字 + 右侧状态标签 */}
              <div className="flex items-center justify-between gap-3">
                {/* Left side: Logo + Model name */}
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  {logoPath && (
                    <img
                      src={logoPath}
                      alt={model.preset.name}
                      className="w-6 h-6 object-contain flex-shrink-0"
                    />
                  )}
                  <span className="font-semibold text-brand text-sm truncate">
                    {model.preset.name}
                  </span>
                </div>

                {/* Right side: Status indicator */}
                <div className="flex-shrink-0" onClick={(e) => handleTagClick(e, model)}>
                  {isDownloading ? (
                    // Downloading: show progress and cancel button
                    <div className="flex items-center gap-1.5" onClick={e => e.stopPropagation()}>
                      <span className="text-xs font-medium text-blue-600">{downloadProgress?.percentage || 0}%</span>
                      {onDownloadCancel && (
                        <button
                          onClick={(e) => {
                            e.stopPropagation();
                            // Cancel all possible downloads (including quantization versions)
                            quantVariants.forEach((v: QuantVariant) => {
                              onDownloadCancel(`${model.preset.id}-${v.quant}`);
                            });
                            onDownloadCancel(model.preset.id);
                          }}
                          className="px-1.5 py-0.5 text-[10px] font-medium text-red-600 bg-red-50 hover:bg-red-100 rounded transition-colors"
                        >
                          {t('models.cancel')}
                        </button>
                      )}
                    </div>
                  ) : isSelected ? (
                    // Selected: show checkmark only
                    <div className="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded bg-white/70">
                      <CheckIcon className="w-3.5 h-3.5 text-emerald-600" />
                      {selectedQuant && (
                        <span className="text-brand/80">
                          {QUANT_LABELS[selectedQuant] ? t(`models.quantLabels.${QUANT_LABELS[selectedQuant]}`) : selectedQuant}
                        </span>
                      )}
                      {hasMultipleQuantVariants && (
                        <span className="text-brand/60 text-[10px]">{isExpanded ? '▲' : '▼'}</span>
                      )}
                    </div>
                  ) : hasMultipleQuantVariants ? (
                    // Multiple quant variants: show default quant label + expand arrow
                    <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium rounded bg-white/70">
                      {/* Download status dot */}
                      <span className={`w-1.5 h-1.5 rounded-full ${isDefaultQuantDownloaded ? 'bg-emerald-500' : 'bg-brand-mint-soft/40'}`} />
                      <span className="text-brand/80">{defaultQuantLabel}</span>
                      <span className="text-brand/60 text-[10px]">{isExpanded ? '▲' : '▼'}</span>
                    </div>
                  ) : isDefaultQuantDownloaded ? (
                    // Single quant, downloaded: show default quant label
                    <div className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium rounded bg-white/70">
                      <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                      <span className="text-brand/80">{defaultQuantLabel || t('models.downloaded')}</span>
                    </div>
                  ) : (
                    // Single quant, not downloaded: show download indicator
                    <div
                      className="flex items-center gap-1 px-2 py-1 text-xs font-medium rounded bg-white/70 cursor-pointer hover:bg-white/80"
                      onClick={(e) => {
                        e.stopPropagation();
                        startDownload(model);
                      }}
                    >
                      <DownloadIcon className="w-3.5 h-3.5 text-brand/70" />
                      <span className="text-gray-600">{t('models.download')}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* 第二行: 模型大小 + 推荐标签 (横跨整行，左对齐 Logo) */}
              <div className="flex items-center gap-2 mt-0.5 pl-9">
                {getModelSize(model) && (
                  <span className="text-xs text-gray-500">{getModelSize(model)}</span>
                )}
                {showRecommendation && (
                  <span className="px-1.5 py-0.5 text-xs font-medium rounded bg-emerald-500 text-gray-800">
                    {t('models.recommended')}
                  </span>
                )}
              </div>

              {/* 第三行: 模型描述 (横跨整行) */}
              {getModelDescription(model.preset.id, model.preset.description, t) && (
                <p className="text-xs text-gray-400 mt-0.5 pl-9">
                  {getModelDescription(model.preset.id, model.preset.description, t)}
                </p>
              )}

              {/* 适用场景标注 */}
              <p className="text-[11px] text-gray-400 mt-0.5 pl-9">
                {model.preset.supportsStreaming ? t('models.scenario.streaming') : t('models.scenario.nonStreaming')}
              </p>

              {/* 模型来源链接 (横跨整行) */}
              {model.preset.sourceUrls && model.preset.sourceUrls.length > 0 && (
                <div className="flex items-center gap-1.5 mt-1 pl-9" onClick={e => e.stopPropagation()}>
                  <span className="text-[11px] text-gray-400">{t('models.source')}:</span>
                  <div className="flex items-center gap-2">
                    {model.preset.sourceUrls.map((source) => (
                      <a
                        key={source.url}
                        href={source.url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-0.5 text-[11px] text-teal-600 hover:text-teal-700 hover:underline"
                      >
                        {source.name}
                        <svg className="w-2.5 h-2.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M7 17L17 7M7 7h10v10" />
                        </svg>
                      </a>
                    ))}
                  </div>
                </div>
              )}

              {/* Accuracy and Speed Scores (横跨整行) */}
              {(model.preset.accuracyScore !== undefined || model.preset.speedScore !== undefined) && (
                <div className="flex items-center gap-4 mt-2 pl-9">
                  {model.preset.accuracyScore !== undefined && (
                    <ScoreBar label={t('models.accuracy')} score={model.preset.accuracyScore} color="blue" />
                  )}
                  {model.preset.speedScore !== undefined && (
                    <ScoreBar label={t('models.speed')} score={model.preset.speedScore} color="green" />
                  )}
                </div>
              )}

              {/* Quant version panel - Show for both downloaded and not downloaded models */}
              {isExpanded && hasMultipleQuantVariants && (
                <div className="mt-2 pt-2 border-t border-gray-100" onClick={e => e.stopPropagation()}>
                  <div className="text-[11px] text-gray-500 mb-1.5">{t('models.quantVersions')}:</div>
                  <div className="space-y-1">
                    {quantVariants.map((variant: QuantVariant) => {
                      const isDownloadedVariant = downloadedQuants.some(q => q.toUpperCase() === variant.quant.toUpperCase());
                      const isSelectedVariant = selectedQuant === variant.quant;

                      return (
                        <div
                          key={variant.quant}
                          className={`relative flex items-center justify-between px-2 py-1.5 rounded text-xs transition-colors ${
                            isDownloadedVariant
                              ? isSelectedVariant
                                ? 'bg-brand-mint/20 border border-brand-mint/40'
                                : 'bg-white/70 hover:bg-white/80 cursor-pointer'
                              : 'hover:bg-gray-100'
                          }`}
                          onClick={isDownloadedVariant && !isSelectedVariant && onSelect ? () => {
                            handleQuantSelect(model, variant.quant, true);
                          } : !isDownloadedVariant ? () => {
                            handleQuantSelect(model, variant.quant, false);
                          } : undefined}
                        >
                          <div className="relative flex items-center gap-1.5 z-10">
                            {/* Radio button style */}
                            <span className={`w-3 h-3 rounded-full border-2 flex items-center justify-center ${
                              isSelectedVariant
                                ? 'border-brand-mint bg-brand-mint'
                                : isDownloadedVariant
                                  ? 'border-white/30'
                                  : 'border-gray-200'
                            }`}>
                              {isSelectedVariant && (
                                <span className="w-1.5 h-1.5 rounded-full bg-white" />
                              )}
                            </span>
                            {/* Display precision label instead of quant name */}
                            <span className="font-medium text-brand/90">
                              {QUANT_LABELS[variant.quant]
                                ? t(`models.quantLabels.${QUANT_LABELS[variant.quant]}`)
                                : variant.quant}
                            </span>
                            {variant.isRecommended && (
                              <span className="px-1 py-0.5 text-[10px] font-medium bg-emerald-500 text-gray-800 rounded">
                                {t('models.recommended')}
                              </span>
                            )}
                          </div>
                          <div className="relative flex items-center gap-2 z-10">
                            <span className="text-gray-400 text-[11px]">{formatBytes(variant.sizeBytes)}</span>
                            {isDownloadedVariant ? (
                              isSelectedVariant ? (
                                <span className="text-blue-600 font-medium text-[10px]">{t('models.currentUse')}</span>
                              ) : (
                                <span className="text-[10px] text-gray-400">{t('models.downloaded')}</span>
                              )
                            ) : (
                              <button
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleQuantSelect(model, variant.quant, false);
                                }}
                                className="px-1.5 py-0.5 text-[10px] font-medium text-blue-600 hover:bg-blue-50 rounded transition-colors"
                              >
                                {t('models.download')}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {/* Downloaded versions statistics */}
                  {downloadedQuants.length > 0 && (
                    <div className="mt-1.5 text-[10px] text-gray-400">
                      {t('models.downloadedCount')}: {downloadedQuants.length}
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        );
      })}
      </div>
    </div>
  );
}