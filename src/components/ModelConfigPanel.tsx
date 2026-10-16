import { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import { open } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';
import type { AsrModelWithStatus } from '../services/config';
import type { Model, GlobalModelConfig } from '../types';
import {
  getAsrModelList,
  getCustomAsrModelDirs,
  addCustomAsrModelDir,
  removeCustomAsrModelDir,
  loadConfig,
  saveConfig,
  parseModelId,
} from '../services/config';
import { createLogger } from '../services/log';
import type { DownloadProgress } from '../services/downloader';
import { subscribeToDownloadComplete } from '../services/downloader';
import {
  checkModelExists,
  invalidateAsrModelsCache,
  listDownloadedModels,
  deleteDownloadedModel,
  openDownloadedModel,
  openModelsDirectory,
} from '../services/downloader';
import type { DownloadedModelInfo } from '../services/downloader';
import { useToast } from './ui/Toast';
import { Info } from 'lucide-react';
import ConfirmModal from './ui/ConfirmModal';
import AsrModelList, { getDefaultQuant } from './AsrModelList';
import { getFullModelId } from '../types';

const log = createLogger('ModelConfigPanel');

interface ModelConfigPanelProps {
  downloadStates?: Record<string, { downloading: boolean; progress?: DownloadProgress }>;
  onDownload?: (model: Model) => void;
  onDownloadCancel?: (modelId: string) => void;
  onConfigUpdate?: () => void; // 通知父组件重新加载配置
  modelQuantPrefs?: Record<string, string>;
  onQuantPrefChange?: (modelId: string, quant: string) => void | Promise<void>;
  /** Pending download model ID - if set, auto-trigger download after loading model list */
  pendingDownloadModelId?: string | null;
  /** Callback when pending download is handled */
  onPendingDownloadHandled?: () => void;
}

// Icons
const CheckIcon = ({ className = 'w-5 h-5' }: { className?: string }) => (
  <svg className={className} fill="none" stroke="currentColor" viewBox="0 0 24 24">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
  </svg>
);

export default function ModelConfigPanel({
  downloadStates = {},
  onDownload,
  onDownloadCancel,
  onConfigUpdate,
  modelQuantPrefs,
  onQuantPrefChange,
  pendingDownloadModelId,
  onPendingDownloadHandled,
}: ModelConfigPanelProps) {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const currentLanguage = i18n.language;

  // State
  const [asrModels, setAsrModels] = useState<AsrModelWithStatus[]>([]);
  const [customDirs, setCustomDirs] = useState<string[]>([]);
  const [globalModelConfig, setGlobalModelConfig] = useState<GlobalModelConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [showCustomDirModal, setShowCustomDirModal] = useState(false);
  // 已下载模型管理
  const [downloadedModels, setDownloadedModels] = useState<DownloadedModelInfo[]>([]);
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null);

  // Load data
  useEffect(() => {
    const loadData = async () => {
      setLoading(true);
      try {
        const [asrResult, customDirsResult, configResult] = await Promise.all([
          getAsrModelList(),
          getCustomAsrModelDirs(),
          loadConfig(),
        ]);
        setAsrModels(asrResult);
        setCustomDirs(customDirsResult);
        setGlobalModelConfig(configResult.globalModelConfig || null);
        log.info(
          `Loaded ${asrResult.length} ASR models, ${customDirsResult.length} custom dirs`
        );
      } catch (err) {
        log.error(`Failed to load model data: ${err}`);
      } finally {
        setLoading(false);
      }
    };
    loadData();
  }, []);

  // 刷新已下载模型文件列表
  const refreshDownloadedModels = useCallback(async () => {
    try {
      const list = await listDownloadedModels();
      setDownloadedModels(list);
    } catch (err) {
      log.error(`Failed to load downloaded models: ${err}`);
    }
  }, []);

  // Reload on download complete
  useEffect(() => {
    let mounted = true;
    const unlisten = subscribeToDownloadComplete(() => {
      if (!mounted) return;
      getAsrModelList()
        .then((asrResult) => {
          if (!mounted) return;
          setAsrModels(asrResult);
        })
        .catch((err) => log.error(`Failed to reload models: ${err}`));
      refreshDownloadedModels();
    });
    return () => {
      mounted = false;
      unlisten.then((fn) => fn());
    };
  }, [refreshDownloadedModels]);

  // 初始加载已下载模型列表
  useEffect(() => {
    refreshDownloadedModels();
  }, [refreshDownloadedModels]);

  // 格式化文件大小
  const formatBytes = (bytes: number): string => {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  };

  // 删除已下载的模型文件（移入废纸篓）
  const handleDeleteModel = async () => {
    if (!deleteTarget) return;
    const filename = deleteTarget;
    setDeleteTarget(null);
    try {
      await deleteDownloadedModel(filename);
      showToast({
        type: 'success',
        title: t('modelConfig.modelDeleted'),
        description: filename,
      });
      // 清缓存后刷新 ASR 模型状态（文件已不存在）
      invalidateAsrModelsCache();
      const [asrResult] = await Promise.all([getAsrModelList()]);
      setAsrModels(asrResult);
      refreshDownloadedModels();
    } catch (err) {
      log.error(`Failed to delete model file: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
        description: String(err),
      });
    }
  };

  // 计算所有已下载模型的总占用
  const totalDownloadedSize = downloadedModels.reduce((sum, m) => sum + m.sizeBytes, 0);

  // Handle pending download - auto-trigger download after model list is loaded
  useEffect(() => {
    if (!pendingDownloadModelId || loading || asrModels.length === 0 || !onDownload) return;

    const triggerPendingDownload = async () => {
      try {
        // 提取基础 ID，解决匹配问题
        const { baseId } = parseModelId(pendingDownloadModelId);
        log.info(`Looking for model with baseId: ${baseId} (from ${pendingDownloadModelId})`);

        // 使用基础 ID 查找模型
        const model = asrModels.find(m => m.preset.id === baseId);

        if (!model) {
          log.warn(`Model not found in list: ${baseId}`);
          showToast({
            type: 'error',
            title: `未找到模型: ${baseId}`,
          });
          return;
        }

        if (model.downloaded && model.preset.downloadUrls?.length > 0) {
          log.info(`Model already downloaded: ${baseId}`);
          showToast({
            type: 'info',
            title: `模型已下载: ${model.preset.name}`,
          });
          return;
        }

        if (!model.downloaded && model.preset.downloadUrls?.length > 0) {
          // Get the default quantization (respect user preference)
          const defaultQuantInfo = getDefaultQuant(model, modelQuantPrefs);
          const quant = defaultQuantInfo?.quant || model.quantVariants?.[0]?.quant;

          // Build Model object for onDownload
          const modelForDownload: Model = {
            id: quant ? `${model.preset.id}-${quant}` : model.preset.id,
            name: model.preset.name,
            backend: model.preset.backend || 'Whisper',
            size: model.preset.size,
            downloaded: false,
            downloadUrls: model.preset.downloadUrls.map(source => ({
              name: source.name,
              url: source.url,
              isChinaAccessible: source.isChinaAccessible,
              priority: source.priority,
            })),
            languages: model.preset.languages,
            description: model.preset.description,
            modelType: 'asr',
            supportsAutoDetect: model.preset.supportsAutoDetect,
            supportsStreaming: model.preset.supportsStreaming,
            accuracyScore: model.preset.accuracyScore,
            speedScore: model.preset.speedScore,
          };

          log.info(`Auto-triggering download for pending model: ${modelForDownload.id}`);
          onDownload(modelForDownload);
        }
      } catch (err) {
        log.error(`Failed to trigger pending download for model ${pendingDownloadModelId}: ${err}`);
        showToast({
          type: 'error',
          title: '触发下载失败',
        });
      } finally {
        // Clear the pending state
        onPendingDownloadHandled?.();
      }
    };

    triggerPendingDownload();
  }, [pendingDownloadModelId, loading, asrModels, onDownload, onPendingDownloadHandled, modelQuantPrefs, showToast]);

  // Handlers
  // Handle ASR model selection
  const handleAsrModelSelect = useCallback(async (modelId: string) => {
    if (!modelId) {
      return;
    }

    // 先检查模型文件是否存在
    const modelExists = await checkModelExists(modelId);

    if (!modelExists) {
      // 模型文件不存在，更新缓存
      await invalidateAsrModelsCache();

      // 提示用户
      showToast({
        type: 'warning',
        title: t('modelConfig.modelFileNotFound'),
        description: t('modelConfig.modelFileNotFoundDesc'),
      });

      // 重新加载模型列表，更新界面状态
      onConfigUpdate?.();
      return;
    }

    // 模型存在，保存配置
    const { baseId, quant } = parseModelId(modelId);
    const newConfig: GlobalModelConfig = {
      asrModel: {
        modelId: baseId,
        quantization: quant,
      },
      llm: {
        providerId: globalModelConfig?.llm?.providerId || '',
        model: globalModelConfig?.llm?.model || '',
        maxTokens: globalModelConfig?.llm?.maxTokens || 1024,
        temperature: globalModelConfig?.llm?.temperature || 0.3,
        enabled: globalModelConfig?.llm?.enabled, // 保留 enabled 状态
      },
    };

    // Save config
    try {
      const config = await loadConfig();
      await saveConfig({
        ...config,
        globalModelConfig: newConfig,
      });

      setGlobalModelConfig(newConfig);
      onConfigUpdate?.();

      showToast({
        type: 'success',
        title: t('common.saved'),
        description: t('home.asrModelUpdated'),
      });
    } catch (err) {
      log.error(`Failed to save ASR model: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
        description: String(err),
      });
    }
  }, [globalModelConfig, onConfigUpdate, showToast, t]);

  // Handle import custom ASR model directory
  const handleImportCustomDir = async () => {
    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: t('modelConfig.importCustomDirTitle'),
      });

      if (selected) {
        const result = await addCustomAsrModelDir(selected as string);
        if (result) {
          // Refresh model list and custom dirs
          const [asrResult, customDirsResult] = await Promise.all([
            getAsrModelList(),
            getCustomAsrModelDirs(),
          ]);
          setAsrModels(asrResult);
          setCustomDirs(customDirsResult);
          // Notify parent to reload config from file
          onConfigUpdate?.();
          showToast({
            type: 'success',
            title: t('modelConfig.customDirAdded'),
            description: selected as string,
          });
        }
      }
    } catch (err) {
      log.error(`Failed to import custom directory: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
        description: String(err),
      });
    }
  };

  // Handle remove custom ASR model directory
  const handleRemoveCustomDir = async (dirPath: string) => {
    try {
      const result = await removeCustomAsrModelDir(dirPath);
      if (result) {
        // Refresh model list and custom dirs
        const [asrResult, customDirsResult] = await Promise.all([
          getAsrModelList(),
          getCustomAsrModelDirs(),
        ]);
        setAsrModels(asrResult);
        setCustomDirs(customDirsResult);
        // Notify parent to reload config from file
        onConfigUpdate?.();
        showToast({
          type: 'success',
          title: t('modelConfig.customDirRemoved'),
          description: dirPath,
        });
      }
    } catch (err) {
      log.error(`Failed to remove custom directory: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
        description: String(err),
      });
    }
  };

  // Check if any ASR model is downloaded
  const hasDownloadedAsr = asrModels.some((m) => m.downloaded);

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
      <div className="mb-6 flex items-center gap-3">
        <img src="/logo.png" alt="" className="w-9 h-9 rounded-lg object-contain shrink-0" />
        <div>
          <h1 className="text-xl font-semibold text-brand-deep mb-2">{t('modelConfig.title')}</h1>
          <p className="text-sm text-brand/80">{t('modelConfig.subtitle')}</p>
        </div>
      </div>

      {/* Section 1: ASR Models - Voice to Text */}
      <section className="bg-white/60 backdrop-blur-xl rounded-2xl border border-gray-100 shadow-sm overflow-visible">
        <div className="px-5 py-4 bg-white/60 backdrop-blur-xl border-b border-gray-100">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-white/70 text-brand/70">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z" />
                </svg>
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-sm font-semibold text-gray-800">{t('modelConfig.asrTitle')}</h2>
                  {hasDownloadedAsr ? (
                    <>
                      <span className="flex items-center gap-1 px-2 py-0.5 text-xs font-medium bg-brand-mint-soft text-brand-deep rounded-full">
                        <CheckIcon className="w-3 h-3" />
                        {t('models.ready')}
                      </span>
                      {/* Info icon with hover tooltip */}
                      <div className="relative group">
                        <Info className="w-4 h-4 text-brand/60 cursor-help" />
                        <div className="absolute top-full left-0 z-50 pt-1 opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200">
                          <div className="w-72 bg-brand-mint-soft/80 backdrop-blur-xl rounded-lg shadow-lg border border-brand-line/60 p-3 text-xs">
                            <p className="font-medium text-gray-800 mb-2">{t('modelConfig.asrMoreModelsInfo')}</p>
                            <div className="space-y-1 mb-2">
                              <button
                                onClick={() => openUrl('https://modelscope.cn/profile/voconly')}
                                className="text-blue-600 hover:text-blue-700 hover:underline block"
                              >
                                ModelScope (魔搭社区)
                              </button>
                              <button
                                onClick={() => openUrl('https://huggingface.co/voconly-org')}
                                className="text-blue-600 hover:text-blue-700 hover:underline block"
                              >
                                HuggingFace
                              </button>
                            </div>
                            <div className="border-t border-gray-100 pt-2 mt-2">
                              <p className="text-brand/70">{t('modelConfig.asrDownloadHint')}</p>
                            </div>
                          </div>
                        </div>
                      </div>
                    </>
                  ) : (
                    <span className="px-2 py-0.5 text-xs font-medium bg-red-50 text-red-600 rounded-full border border-red-200">
                      必须选择
                    </span>
                  )}
                </div>
                <p className="text-sm text-brand/70 mt-0.5">{t('modelConfig.asrSubtitle')}</p>
              </div>
            </div>
            {/* Custom model directories button */}
            <button
              onClick={() => setShowCustomDirModal(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-brand bg-white/70 border border-gray-1000 rounded-lg hover:bg-gray-200 hover:text-brand transition-colors"
              title={t('modelConfig.customDirManageHint')}
            >
              <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
              </svg>
              {t('modelConfig.customDirManage')}
            </button>
          </div>
        </div>

        <div className="p-5">
          {/* Warning for no ASR */}
          {!hasDownloadedAsr && (
            <div className="p-3 bg-brand-bg border border-brand-line rounded-lg mb-4">
              <p className="text-sm text-brand">{t('modelConfig.asrRequired')}</p>
            </div>
          )}

          <AsrModelList
            models={asrModels}
            selectedModelId={globalModelConfig?.asrModel ? getFullModelId(globalModelConfig.asrModel) : ''}
            onSelect={handleAsrModelSelect}
            downloadStates={downloadStates}
            onDownload={onDownload}
            onDownloadCancel={onDownloadCancel}
            currentLanguage={currentLanguage}
            layout="accordion"
            modelQuantPrefs={modelQuantPrefs}
            onQuantPrefChange={onQuantPrefChange}
          />
        </div>
      </section>

      {/* Section 2: Downloaded Model Files Management */}
      <section className="bg-white/60 backdrop-blur-xl rounded-2xl border border-gray-100 shadow-sm overflow-visible">
        <div className="px-5 py-4 bg-white/60 backdrop-blur-xl border-b border-gray-100">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-white/70 text-brand/70">
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                </svg>
              </div>
              <div>
                <h2 className="text-sm font-semibold text-gray-800">{t('modelConfig.downloadedModelsTitle')}</h2>
                <p className="text-sm text-brand/70 mt-0.5">{t('modelConfig.downloadedModelsSubtitle')}</p>
              </div>
            </div>
            {downloadedModels.length > 0 && (
              <div className="flex items-center gap-2">
                <span className="text-xs text-brand/70">{t('modelConfig.totalModelsSize', { size: formatBytes(totalDownloadedSize) })}</span>
                <button
                  onClick={() => openModelsDirectory()}
                  className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-brand bg-white/70 border border-gray-1000 rounded-lg hover:bg-gray-200 hover:text-brand transition-colors"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                  </svg>
                  {t('modelConfig.openModelsDir')}
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="p-5">
          {downloadedModels.length === 0 ? (
            <div className="text-center py-10 text-brand/60">
              <svg className="w-10 h-10 mx-auto mb-2 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M4 16l4.586-4.586a2 2 0 012.828 0L16 16m-2-2l1.586-1.586a2 2 0 012.828 0L20 14m-2-6h.01M6 20h12a2 2 0 002-2V6a2 2 0 00-2-2H6a2 2 0 00-2 2v12a2 2 0 002 2z" />
              </svg>
              <p className="text-sm">{t('modelConfig.noDownloadedModels')}</p>
              <p className="text-xs text-brand/60 mt-1">{t('modelConfig.downloadModelsHint')}</p>
            </div>
          ) : (
            <div className="space-y-2">
              {downloadedModels.map((model) => (
                <div
                  key={model.filename}
                  className="flex items-center gap-3 px-3 py-2.5 bg-white/60 backdrop-blur-xl rounded-lg group hover:bg-gray-100 transition-colors"
                >
                  <div className="flex items-center justify-center w-8 h-8 rounded-lg bg-white/60 backdrop-blur-xl border border-gray-100 flex-shrink-0">
                    <svg className="w-4 h-4 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                    </svg>
                  </div>
                  <div className="flex-1 min-w-0">
                    <p className="text-sm text-gray-800 font-medium truncate" title={model.filename}>{model.filename}</p>
                    <p className="text-xs text-brand/60">{formatBytes(model.sizeBytes)} · {model.modifiedAt}</p>
                  </div>
                  <div className="flex items-center gap-1 flex-shrink-0">
                    <button
                      onClick={() => openDownloadedModel(model.filename)}
                      className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-brand bg-white/60 backdrop-blur-xl border border-gray-1000 rounded-lg hover:bg-gray-100 hover:text-brand transition-colors"
                      title={t('modelConfig.openInFinder')}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                      </svg>
                      {t('modelConfig.openInFinder')}
                    </button>
                    <button
                      onClick={() => setDeleteTarget(model.filename)}
                      className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-500 bg-white/60 backdrop-blur-xl border border-red-200 rounded-lg hover:bg-red-50 hover:text-red-600 transition-colors"
                      title={t('modelConfig.deleteModelFile')}
                    >
                      <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                        <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
                      </svg>
                      {t('modelConfig.deleteModelFile')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      {/* Delete Model Confirmation Modal */}
      <ConfirmModal
        isOpen={deleteTarget !== null}
        title={t('modelConfig.deleteModelConfirmTitle')}
        message={t('modelConfig.deleteModelConfirmMessage', { name: deleteTarget ?? '' })}
        confirmText={t('modelConfig.deleteModelFile')}
        cancelText={t('common.cancel')}
        onConfirm={handleDeleteModel}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* Custom Directory Management Modal */}
      {showCustomDirModal && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 overflow-hidden min-h-[320px] flex flex-col border border-brand-line/60">
            {/* Header */}
            <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
              <h3 className="text-base font-semibold text-gray-800">{t('modelConfig.customDirModalTitle')}</h3>
              <button
                onClick={() => setShowCustomDirModal(false)}
                className="p-1.5 text-brand/60 hover:text-brand hover:bg-gray-100 rounded-lg transition-colors"
              >
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            {/* Content */}
            <div className="px-4 py-3 flex-1">
              <p className="text-sm text-brand/70 mb-3">{t('modelConfig.customDirModalDesc')}</p>

              {/* Add button */}
              <button
                onClick={handleImportCustomDir}
                className="inline-flex items-center gap-1.5 px-2 py-1 rounded bg-white/70 text-sm text-brand/80 hover:bg-gray-200 hover:text-brand transition-colors"
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4v16m8-8H4" />
                </svg>
                <span>{t('modelConfig.addCustomDir')}</span>
              </button>

              {/* Directory list */}
              <div className="mt-3">
                {customDirs.length === 0 ? (
                  <div className="text-center py-10 text-brand/60">
                    <svg className="w-10 h-10 mx-auto mb-2 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                    </svg>
                    <p className="text-sm">{t('modelConfig.noCustomDirs')}</p>
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {customDirs.map((dirPath) => (
                      <div
                        key={dirPath}
                        className="flex items-center gap-2 px-3 py-2 bg-white/60 backdrop-blur-xl rounded-lg group hover:bg-gray-100 transition-colors"
                      >
                        <svg className="w-4 h-4 text-brand/60 flex-shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z" />
                        </svg>
                        <span className="flex-1 text-sm text-brand/80 truncate" title={dirPath}>{dirPath}</span>
                        <button
                          onClick={() => handleRemoveCustomDir(dirPath)}
                          className="p-1 text-brand/60 hover:text-red-400 hover:bg-red-500/10 rounded transition-colors"
                          title={t('modelConfig.removeCustomDir')}
                        >
                          <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                          </svg>
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            {/* Footer */}
            <div className="px-4 py-3 border-t border-gray-100 flex justify-center">
              <button
                onClick={() => setShowCustomDirModal(false)}
                className="px-8 py-2 bg-brand-mint-soft text-brand-deep text-sm rounded-lg font-medium hover:bg-brand-mint/70 transition-colors"
              >
                {t('common.close')}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
