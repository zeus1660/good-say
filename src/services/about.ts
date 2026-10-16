// src/services/about.ts
// 关于页信息远程下发：打开 AboutModal 时拉取，失败回退本地默认值（离线可用）
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('about');

/** 关于配置本地缓存键：最后一次成功从服务端下发的配置，失败时优先回退缓存而非硬编码 */
const ABOUT_CACHE_KEY = 'about.configCache';

export interface AboutConfig {
  /** 应用名 */
  appName: string;
  /** 应用版本（服务端下发；设置页「当前版本」优先展示此值，为空则回退本地版本号） */
  appVersion: string;
  /** 检查更新链接（服务端下发；设置页「检查更新」按钮跳转地址，为空则保留本地检查更新逻辑） */
  updateUrl: string;
  /** 项目简介 */
  description: string;
  /** 详细介绍段落（服务端下发，客户端展示详细描述） */
  detailDescription: string;
  /** 隐私说明（服务端下发，客户端展示隐私承诺） */
  privacyNote: string;
  /** 作者 */
  author: string;
  /** 联系邮箱 */
  email: string;
  /** 官网地址（空则隐藏入口） */
  website: string;
  /** 致谢标签 */
  acknowledgements: string[];
  /** 版权方（展示为 © {year} {copyright}） */
  copyright: string;
  /** 版权声明小字（致谢下方；优先服务端下发，失败/离线回退本地默认） */
  attribution: string;
}

export const DEFAULT_ABOUT_CONFIG: AboutConfig = {
  appName: '妙话·GoodSay',
  appVersion: '',
  updateUrl: '',
  description: '本地优先的 AI 语音输入助手',
  detailDescription:
    '妙话·GoodSay 是一款免费、开源、本地优先的 AI 语音输入助手，完全运行在你的设备上。它将语音在本地转换为文字，并通过 AI 进行润色、翻译、整理和结构化处理，让你在任何应用中用说话代替键盘输入。',
  privacyNote: '无需上传音频，不依赖云端服务，保护你的隐私。',
  author: 'liu5xin',
  email: 'liu5xin@139.com',
  website: '',
  acknowledgements: ['老幸.AI', 'whisper.cpp', 'Tauri', 'Qwen'],
  copyright: '妙话·GoodSay',
  attribution: '妙话·GoodSay v1.0.0 · 基于开源项目 Voconly · 保留原作者 老幸.AI 的 MIT 版权声明 · 不允许二次开发',
};

function mergeConfig(data: Partial<AboutConfig>): AboutConfig {
  return {
    ...DEFAULT_ABOUT_CONFIG,
    ...data,
    acknowledgements: Array.isArray(data.acknowledgements)
      ? data.acknowledgements
      : DEFAULT_ABOUT_CONFIG.acknowledgements,
  };
}

/** 读取本地缓存的关于配置（上一次成功下发），无缓存或解析失败返回 null */
export function readAboutCache(): AboutConfig | null {
  try {
    const raw = localStorage.getItem(ABOUT_CACHE_KEY);
    if (!raw) return null;
    return mergeConfig(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function fetchRemote(): Promise<AboutConfig | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：优先回退上次成功下发的缓存，无缓存才走本地默认
    return readAboutCache() ?? null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/about-config/`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<AboutConfig>;
    const merged = mergeConfig(data);
    try {
      // 成功后持久化：后续离线/失败时优先回退本次成功下发的内容
      localStorage.setItem(ABOUT_CACHE_KEY, JSON.stringify(merged));
    } catch {
      /* 缓存失败不影响使用 */
    }
    log.info('About config loaded from server: ' + serverUrl);
    return merged;
  } catch (err) {
    log.warn('About config fetch failed, use cache/default: ' + String(err));
    return readAboutCache() ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/** 打开 AboutModal 时调用：成功返回服务端配置，失败/未配置返回 null（由调用方回退本地默认） */
export async function fetchAboutConfig(): Promise<AboutConfig | null> {
  return fetchRemote();
}
