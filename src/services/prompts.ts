// src/services/prompts.ts
// 场景提示词（官方推荐）远程下发：从服务端拉取官方推荐提示词，失败/超时优先回退本地缓存，无缓存返回 null（由调用方回退本地内置）
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('prompts');

export interface ScenePrompt {
  key: string;
  name: string;
  prompt: string;
  lang: 'zh' | 'en';
}

/** 官方提示词本地缓存键（按语言）：最后一次成功下发内容，失败时优先回退缓存而非本地内置 */
const PROMPTS_CACHE_PREFIX = 'prompts.cache.';

/** 读取本地缓存的官方提示词（上一次成功下发），无缓存或解析失败返回 null */
function readCache(lang: 'zh' | 'en'): ScenePrompt[] | null {
  try {
    const raw = localStorage.getItem(PROMPTS_CACHE_PREFIX + lang);
    if (!raw) return null;
    const data = JSON.parse(raw) as ScenePrompt[];
    return Array.isArray(data) ? data : null;
  } catch {
    return null;
  }
}

/** 拉取官方推荐提示词：未启用远程 / 失败 / 超时优先返回本地缓存，无缓存返回 null */
export async function fetchOfficialPrompts(lang: 'zh' | 'en'): Promise<ScenePrompt[] | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    return readCache(lang);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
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
    try {
      // 成功后持久化：后续离线/失败时优先回退本次成功下发的内容
      localStorage.setItem(PROMPTS_CACHE_PREFIX + lang, JSON.stringify(data));
    } catch {
      /* 缓存失败不影响使用 */
    }
    log.info(`Official prompts loaded from server (lang=${lang}): ${data.length} items`);
    return data;
  } catch (err) {
    log.warn('Official prompts fetch failed, use cache/fallback: ' + String(err));
    return readCache(lang);
  } finally {
    clearTimeout(timer);
  }
}
