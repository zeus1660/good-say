// src/services/prompts.ts
// 场景提示词（官方推荐）远程下发：从服务端拉取官方推荐提示词，失败返回 null（由调用方回退本地）
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('prompts');

export interface ScenePrompt {
  key: string;
  name: string;
  prompt: string;
  lang: 'zh' | 'en';
}

/** 拉取官方推荐提示词：未启用远程 / 失败 / 超时返回 null */
export async function fetchOfficialPrompts(lang: 'zh' | 'en'): Promise<ScenePrompt[] | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/prompts/?lang=${lang}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as ScenePrompt[];
    log.info(`Official prompts loaded from server (lang=${lang}): ${data.length} items`);
    return data;
  } catch (err) {
    log.warn('Official prompts fetch failed, use local fallback: ' + String(err));
    return null;
  } finally {
    clearTimeout(timer);
  }
}
