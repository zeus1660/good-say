// src/services/about.ts
// 关于页信息远程下发：打开 AboutModal 时拉取，失败回退本地默认值（离线可用）
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('about');

export interface AboutConfig {
  /** 应用名 */
  appName: string;
  /** 应用版本（服务端预留；客户端展示始终用本地版本号，不采用此值） */
  appVersion: string;
  /** 项目简介 */
  description: string;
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
}

export const DEFAULT_ABOUT_CONFIG: AboutConfig = {
  appName: '妙话·GoodSay',
  appVersion: '',
  description: '本地优先的 AI 语音输入助手',
  author: 'liu5xin',
  email: 'liu5xin@139.com',
  website: '',
  acknowledgements: ['老幸.AI', 'whisper.cpp', 'Tauri', 'Qwen'],
  copyright: '妙话·GoodSay',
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

async function fetchRemote(): Promise<AboutConfig | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：直接走本地默认
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/about-config`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<AboutConfig>;
    log.info('About config loaded from server: ' + serverUrl);
    return mergeConfig(data);
  } catch (err) {
    log.warn('About config fetch failed, use local default: ' + String(err));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 打开 AboutModal 时调用：成功返回服务端配置，失败/未配置返回 null（由调用方回退本地默认） */
export async function fetchAboutConfig(): Promise<AboutConfig | null> {
  return fetchRemote();
}
