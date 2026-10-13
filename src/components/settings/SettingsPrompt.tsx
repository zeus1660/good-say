import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { UserPromptType, UserPromptPresets } from '../../types';
import { getLlmPromptPresets, saveLlmPromptPresets } from '../../services/llm';
import { fetchOfficialPrompts, type ScenePrompt } from '../../services/prompts';
import { createLogger } from '../../services/log';
import { useToast } from '../ui/Toast';

const log = createLogger('SettingsPrompt');

// 内置提示词类型（官方推荐）
const BUILTIN_PROMPT_TYPES: UserPromptType[] = ['LightPolish', 'Translate', 'ProfessionalPolish', 'MeetingSecretary', 'KeyPoints'];

// Prompt type labels
const getPromptTypeLabel = (type: UserPromptType | string, t: (key: string) => string): string => {
  if (type === 'LightPolish') return t('llmConfig.promptTypes.lightPolish');
  if (type === 'Translate') return t('llmConfig.promptTypes.translate');
  if (type === 'ProfessionalPolish') return t('llmConfig.promptTypes.professionalPolish');
  if (type === 'MeetingSecretary') return t('llmConfig.promptTypes.meetingSecretary');
  if (type === 'KeyPoints') return t('llmConfig.promptTypes.keyPoints');
  if (type === 'Custom') return t('llmConfig.promptTypes.custom');
  return type;
};

// 内置预设的 key 类型
type BuiltinPresetKey = 'lightPolish' | 'translate' | 'professionalPolish' | 'meetingSecretary' | 'keyPoints';

// Helper: Get default presets from i18n
const getDefaultPresets = (t: (key: string) => string): UserPromptPresets => ({
  lightPolish: t('llmConfig.presets.lightPolish'),
  translate: t('llmConfig.presets.translate'),
  professionalPolish: t('llmConfig.presets.professionalPolish'),
  meetingSecretary: t('llmConfig.presets.meetingSecretary'),
  keyPoints: t('llmConfig.presets.keyPoints'),
  customPresets: {},
});

// Helper: Convert frontend display type to backend preset key
const frontendTypeToBackendKey = (type: UserPromptType): BuiltinPresetKey => {
  switch (type) {
    case 'LightPolish': return 'lightPolish';
    case 'Translate': return 'translate';
    case 'ProfessionalPolish': return 'professionalPolish';
    case 'MeetingSecretary': return 'meetingSecretary';
    case 'KeyPoints': return 'keyPoints';
    default: return 'lightPolish';
  }
};

// Helper: Convert backend preset key to frontend display type
const backendKeyToFrontendType = (key: BuiltinPresetKey): UserPromptType => {
  switch (key) {
    case 'lightPolish': return 'LightPolish';
    case 'translate': return 'Translate';
    case 'professionalPolish': return 'ProfessionalPolish';
    case 'meetingSecretary': return 'MeetingSecretary';
    case 'keyPoints': return 'KeyPoints';
  }
};

// Helper: Build official prompt map (server first, local fallback)
const buildOfficialMap = (
  remote: ScenePrompt[] | null,
  defaultPresets: UserPromptPresets,
  t: (key: string) => string,
  lang: 'zh' | 'en',
): Record<BuiltinPresetKey, ScenePrompt> => {
  const map = {} as Record<BuiltinPresetKey, ScenePrompt>;
  const builtinKeys: BuiltinPresetKey[] = ['lightPolish', 'translate', 'professionalPolish', 'meetingSecretary', 'keyPoints'];
  for (const key of builtinKeys) {
    const remoteItem = remote?.find((item) => item.key === key);
    const type = backendKeyToFrontendType(key);
    map[key] = remoteItem
      ? { key: remoteItem.key, name: remoteItem.name || getPromptTypeLabel(type, t), prompt: remoteItem.prompt, lang: remoteItem.lang }
      : { key, name: getPromptTypeLabel(type, t), prompt: defaultPresets[key] || '', lang };
  }
  return map;
};

// Helper: Remove {text} placeholder from prompt for display
const removeTextPlaceholder = (prompt: string): string => {
  return prompt.replace(/\s*\{text\}\s*$/g, '').replace(/\s*\{text\}\s*/g, ' ');
};

// Helper: Add {text} placeholder to prompt for storage
const addTextPlaceholder = (prompt: string): string => {
  const trimmed = prompt.trim();
  if (!trimmed) return '{text}';
  if (trimmed.endsWith('{text}')) return trimmed;
  return `${trimmed} {text}`;
};

export default function SettingsPrompt() {
  const { t, i18n } = useTranslation();
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [refreshingOfficial, setRefreshingOfficial] = useState(false);

  // 当前选中的预设类型（内置 key 为官方推荐，其余为用户自建）
  const [selectedType, setSelectedType] = useState<UserPromptType | string>('LightPolish');

  // 官方推荐（只读，服务端下发 / 本地默认回退）
  const [officialMap, setOfficialMap] = useState<Record<BuiltinPresetKey, ScenePrompt>>({
    lightPolish: { key: 'lightPolish', name: '', prompt: '', lang: 'zh' },
    translate: { key: 'translate', name: '', prompt: '', lang: 'zh' },
    professionalPolish: { key: 'professionalPolish', name: '', prompt: '', lang: 'zh' },
    meetingSecretary: { key: 'meetingSecretary', name: '', prompt: '', lang: 'zh' },
    keyPoints: { key: 'keyPoints', name: '', prompt: '', lang: 'zh' },
  });

  // 用户自建预设（可增删改）
  const [presets, setPresets] = useState<UserPromptPresets>({
    lightPolish: '',
    translate: '',
    professionalPolish: '',
    meetingSecretary: '',
    keyPoints: '',
    customPresets: {},
  });

  // 当前编辑的提示词内容
  const [currentPromptValue, setCurrentPromptValue] = useState('');

  // 添加新预设状态
  const [isAddingPreset, setIsAddingPreset] = useState(false);
  const [newPresetName, setNewPresetName] = useState('');

  const isOfficialSelected = BUILTIN_PROMPT_TYPES.includes(selectedType as UserPromptType);

  // 加载预设数据
  useEffect(() => {
    const loadPresets = async () => {
      setLoading(true);
      try {
        const defaultPresets = getDefaultPresets(t);
        const savedPresets = await getLlmPromptPresets();
        const lang: 'zh' | 'en' = (i18n.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';

        // 用户自建预设
        const customPresets = savedPresets?.customPresets || {};

        // 官方推荐：优先服务端，失败/未启用回退本地 i18n 默认
        const remote = await fetchOfficialPrompts(lang);
        const official = buildOfficialMap(remote, defaultPresets, t, lang);

        setOfficialMap(official);
        setPresets({ ...defaultPresets, customPresets });
        setSelectedType('LightPolish');
        setCurrentPromptValue(official.lightPolish?.prompt || defaultPresets.lightPolish);
      } catch (err) {
        log.error(`Failed to load presets: ${err}`);
      } finally {
        setLoading(false);
      }
    };
    loadPresets();
  }, [t, i18n.language]);

  // 切换预设类型
  const handleTypeChange = (type: UserPromptType | string) => {
    setSelectedType(type);

    if (BUILTIN_PROMPT_TYPES.includes(type as UserPromptType)) {
      // 官方推荐：只读展示
      const key = frontendTypeToBackendKey(type as UserPromptType);
      setCurrentPromptValue(officialMap[key]?.prompt || '');
    } else {
      // 用户自建
      const customValue = presets.customPresets?.[type] || '';
      setCurrentPromptValue(removeTextPlaceholder(customValue));
    }
  };

  // 更新提示词内容（仅用户自建可编辑）
  const handlePromptChange = (value: string) => {
    if (isOfficialSelected) return;

    setCurrentPromptValue(value);
    const valueWithPlaceholder = addTextPlaceholder(value);
    setPresets(prev => ({
      ...prev,
      customPresets: { ...prev.customPresets, [selectedType]: valueWithPlaceholder }
    }));
  };

  // 复制官方推荐到用户自建
  const handleCopyToCustom = () => {
    if (!isOfficialSelected) return;

    const key = frontendTypeToBackendKey(selectedType as UserPromptType);
    const official = officialMap[key];
    if (!official?.prompt) return;

    const baseName = official.name || getPromptTypeLabel(selectedType as UserPromptType, t);
    const existingNames = Object.keys(presets.customPresets || {});
    let name = baseName;
    let suffix = 2;
    while (existingNames.includes(name) || existingNames.includes(name.toLowerCase())) {
      name = `${baseName}(${suffix})`;
      suffix += 1;
    }

    setPresets(prev => ({
      ...prev,
      customPresets: { ...prev.customPresets, [name]: addTextPlaceholder(official.prompt) },
    }));

    showToast({ type: 'success', title: t('settings.prompt.copiedToCustom') });
  };

  // 刷新官方推荐
  const handleRefreshOfficial = async () => {
    setRefreshingOfficial(true);
    try {
      const lang: 'zh' | 'en' = (i18n.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh';
      const remote = await fetchOfficialPrompts(lang);
      if (remote && remote.length > 0) {
        const map = buildOfficialMap(remote, getDefaultPresets(t), t, lang);
        setOfficialMap(map);
        if (isOfficialSelected) {
          const key = frontendTypeToBackendKey(selectedType as UserPromptType);
          setCurrentPromptValue(map[key]?.prompt || '');
        }
        showToast({ type: 'success', title: t('common.saved') });
      } else {
        showToast({ type: 'error', title: t('common.error') });
      }
    } catch (err) {
      log.error(`Failed to refresh official prompts: ${err}`);
      showToast({ type: 'error', title: t('common.error') });
    } finally {
      setRefreshingOfficial(false);
    }
  };

  // 添加新预设
  const handleAddPreset = () => {
    const name = newPresetName.trim();
    if (!name) return;

    // 检查是否已存在（含官方推荐显示名与自建名）
    const existingNames = [
      ...BUILTIN_PROMPT_TYPES.map((type) => getPromptTypeLabel(type, t)),
      ...BUILTIN_PROMPT_TYPES.map((type) => {
        const key = frontendTypeToBackendKey(type as UserPromptType);
        return officialMap[key]?.name || '';
      }).filter(Boolean),
      ...Object.keys(presets.customPresets || {}),
    ];
    if (existingNames.includes(name) || existingNames.includes(name.toLowerCase())) {
      showToast({
        type: 'error',
        title: t('llmConfig.presetNameExists'),
      });
      return;
    }

    // 添加新预设
    setPresets(prev => ({
      ...prev,
      customPresets: { ...prev.customPresets, [name]: '{text}' }
    }));

    // 选中新预设
    setSelectedType(name);
    setCurrentPromptValue('');

    setNewPresetName('');
    setIsAddingPreset(false);

    showToast({
      type: 'success',
      title: t('llmConfig.presetAdded'),
    });
  };

  // 删除自定义预设
  const handleDeletePreset = (presetName: string) => {
    setPresets(prev => {
      const newCustomPresets = { ...prev.customPresets };
      delete newCustomPresets[presetName];
      return { ...prev, customPresets: newCustomPresets };
    });

    // 如果删除的是当前选中的，切换回 LightPolish 官方推荐
    if (selectedType === presetName) {
      setSelectedType('LightPolish');
      setCurrentPromptValue(officialMap.lightPolish?.prompt || '');
    }

    showToast({
      type: 'success',
      title: t('llmConfig.presetDeleted'),
    });
  };

  // 恢复出厂设置：清空用户自建预设（官方推荐/本地默认不变）
  const handleResetFactory = () => {
    if (!window.confirm(t('settings.prompt.resetFactoryConfirm'))) return;

    setPresets(prev => ({ ...prev, customPresets: {} }));

    // 若当前选中自建，切换回官方推荐
    if (!isOfficialSelected) {
      setSelectedType('LightPolish');
      setCurrentPromptValue(officialMap.lightPolish?.prompt || '');
    }

    showToast({ type: 'success', title: t('settings.prompt.resetToFactory') });
  };

  // 保存所有预设（内置 5 key 取官方推荐或本地默认值 + 用户自建，保持旧后端存储格式兼容）
  const handleSave = async () => {
    setSaving(true);
    try {
      const presetsToSave: UserPromptPresets = {
        lightPolish: officialMap.lightPolish?.prompt || presets.lightPolish || '',
        translate: officialMap.translate?.prompt || presets.translate || '',
        professionalPolish: officialMap.professionalPolish?.prompt || presets.professionalPolish || '',
        meetingSecretary: officialMap.meetingSecretary?.prompt || presets.meetingSecretary || '',
        keyPoints: officialMap.keyPoints?.prompt || presets.keyPoints || '',
        customPresets: presets.customPresets || {},
      };

      await saveLlmPromptPresets(presetsToSave);
      log.info('Presets saved successfully');

      showToast({
        type: 'success',
        title: t('common.saved'),
      });
    } catch (err) {
      log.error(`Failed to save presets: ${err}`);
      showToast({
        type: 'error',
        title: t('common.error'),
      });
    } finally {
      setSaving(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="text-brand/70">{t('common.loading')}</div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="mb-6">
        <h1 className="text-xl font-semibold text-brand-deep mb-2">{t('settings.prompt.title')}</h1>
        <p className="text-sm text-brand/70">{t('settings.prompt.subtitle')}</p>
      </div>

      {/* 官方推荐区（只读，服务端下发） */}
      <div className="p-4 rounded-xl bg-brand-mint-soft/60 backdrop-blur-xl border border-brand-mint/40">
        <div className="flex items-start justify-between gap-4 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-brand-deep">{t('settings.prompt.officialPrompts')}</h2>
            <p className="text-xs text-brand/60 mt-1">{t('settings.prompt.officialReadonlyTip')}</p>
          </div>
          <button
            type="button"
            onClick={handleRefreshOfficial}
            disabled={refreshingOfficial}
            className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-brand/80 bg-white/70 rounded-lg border border-brand-mint/40 hover:bg-white disabled:opacity-50 disabled:cursor-not-allowed transition-colors shrink-0"
            title={t('settings.prompt.refresh')}
          >
            <svg
              className={`w-3.5 h-3.5 ${refreshingOfficial ? 'animate-spin' : ''}`}
              fill="none" stroke="currentColor" viewBox="0 0 24 24"
            >
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            {t('settings.prompt.refresh')}
          </button>
        </div>

        <div className="flex flex-wrap gap-2 mb-4">
          {BUILTIN_PROMPT_TYPES.map((type) => {
            const key = frontendTypeToBackendKey(type as UserPromptType);
            const name = officialMap[key]?.name || getPromptTypeLabel(type, t);
            return (
              <button
                key={type}
                type="button"
                onClick={() => handleTypeChange(type)}
                className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-colors ${
                  selectedType === type
                    ? 'bg-brand-mint-soft text-brand-deep border border-brand-mint/70'
                    : 'bg-white/70 text-brand hover:bg-white border border-transparent'
                }`}
              >
                {name}
              </button>
            );
          })}
        </div>

        {isOfficialSelected && (
          <div>
            <label className="block text-sm font-medium text-brand/70 mb-2">
              {t('settings.prompt.editPrompt')}
            </label>
            <textarea
              value={currentPromptValue}
              readOnly
              rows={12}
              className="w-full px-4 py-3 bg-white/60 border border-brand-mint/40 rounded-lg text-sm text-brand focus:ring-2 focus:ring-brand-mint focus:border-transparent resize-none"
              placeholder={t('llmConfig.promptPlaceholder')}
            />
            <div className="flex justify-end mt-3">
              <button
                type="button"
                onClick={handleCopyToCustom}
                className="px-4 py-2 text-sm font-medium text-brand-deep bg-brand-mint-soft rounded-lg border border-brand-mint/50 hover:bg-brand-mint/70 transition-colors"
              >
                {t('settings.prompt.copyToCustom')}
              </button>
            </div>
          </div>
        )}
      </div>

      {/* 用户自建区（可增删改） */}
      <div className="p-4 rounded-xl bg-white/60 backdrop-blur-xl border border-gray-100">
        <div className="flex items-center justify-between gap-4 mb-3">
          <div>
            <h2 className="text-sm font-semibold text-brand-deep">{t('settings.prompt.customPrompts')}</h2>
          </div>
          <button
            type="button"
            onClick={handleResetFactory}
            className="flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-red-600/80 bg-white/70 rounded-lg border border-red-200/60 hover:bg-red-50 transition-colors shrink-0"
          >
            <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15" />
            </svg>
            {t('settings.prompt.resetToFactory')}
          </button>
        </div>

        <div className="flex flex-wrap gap-2 mb-4">
          {Object.keys(presets.customPresets || {}).map((presetName) => (
            <div key={presetName} className="relative group">
              <button
                type="button"
                onClick={() => handleTypeChange(presetName)}
                className={`px-3 py-1.5 text-sm font-medium rounded-lg transition-colors ${
                  selectedType === presetName
                    ? 'bg-brand-mint-soft text-brand-deep'
                    : 'bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200'
                }`}
              >
                {presetName}
              </button>
              {/* 删除按钮 */}
              <button
                type="button"
                onClick={() => handleDeletePreset(presetName)}
                className="absolute -top-1 -right-1 w-4 h-4 bg-red-500 text-white rounded-full opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center text-xs leading-none hover:bg-red-600"
                title={t('llmConfig.deletePreset')}
              >
                ×
              </button>
            </div>
          ))}

          {/* 添加新预设 */}
          {isAddingPreset ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={newPresetName}
                onChange={(e) => setNewPresetName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddPreset();
                  if (e.key === 'Escape') {
                    setIsAddingPreset(false);
                    setNewPresetName('');
                  }
                }}
                placeholder={t('llmConfig.newPresetName')}
                autoFocus
                className="w-28 px-2 py-1 text-sm bg-white/70 border border-gray-1000 rounded-lg focus:ring-2 focus:ring-brand-mint focus:border-transparent"
              />
              <button
                type="button"
                onClick={handleAddPreset}
                disabled={!newPresetName.trim()}
                className="p-1 text-green-600 hover:text-green-700 disabled:opacity-50"
                title={t('common.confirm')}
              >
                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M5 13l4 4L19 7" />
                </svg>
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setIsAddingPreset(true)}
              className="px-3 py-1.5 text-sm font-medium rounded-lg transition-colors bg-white/60 backdrop-blur-xl text-brand/70 hover:bg-gray-100 hover:text-brand border border-gray-100"
              title={t('llmConfig.addPreset')}
            >
              + {t('settings.prompt.addPreset')}
            </button>
          )}
        </div>

        {!isOfficialSelected && (
          <div>
            <label className="block text-sm font-medium text-brand/70 mb-2">
              {t('settings.prompt.editPrompt')}
            </label>
            <textarea
              value={currentPromptValue}
              onChange={(e) => handlePromptChange(e.target.value)}
              rows={12}
              className="w-full px-4 py-3 bg-white/70 border border-gray-1000 rounded-lg text-sm text-brand focus:ring-2 focus:ring-brand-mint focus:border-transparent resize-none"
              placeholder={t('llmConfig.promptPlaceholder')}
            />
            <p className="mt-2 text-xs text-brand/60">
              {t('llmConfig.promptTip')}
            </p>
          </div>
        )}
      </div>

      {/* Save Button */}
      <div className="flex justify-end pt-4">
        <button
          onClick={handleSave}
          disabled={saving}
          className="px-6 py-2.5 bg-brand-mint-soft text-brand-deep text-sm font-medium rounded-lg hover:bg-brand-mint/70 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        >
          {saving ? t('common.saving') : t('common.save')}
        </button>
      </div>
    </div>
  );
}
