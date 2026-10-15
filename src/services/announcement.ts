// src/services/announcement.ts
// 公告远程下发：设置页打开时拉取，失败/超时优先回退本地缓存，无缓存回退空列表（离线可用）
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('announcement');

export interface AnnouncementItem {
  /** 公告标题 */
  title: string;
  /** 公告正文 */
  content: string;
  /** 发布日期（YYYY-MM-DD） */
  createdAt: string;
}

export interface AnnouncementsResult {
  /** 服务端配置的客户端默认显示条数（折叠态），展开后显示全部 */
  maxItems: number;
  /** 全部已发布公告（置顶优先、时间倒序） */
  items: AnnouncementItem[];
}

export const DEFAULT_ANNOUNCEMENTS: AnnouncementsResult = {
  maxItems: 3,
  items: [],
};

/** 公告本地缓存键：最后一次成功下发内容，失败时优先回退缓存而非空列表 */
const ANNOUNCEMENT_CACHE_KEY = 'announcement.cache';

/** 读取本地缓存的公告（上一次成功下发），无缓存或解析失败返回 null */
function readCache(): AnnouncementsResult | null {
  try {
    const raw = localStorage.getItem(ANNOUNCEMENT_CACHE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AnnouncementsResult;
  } catch {
    return null;
  }
}

async function fetchRemote(): Promise<AnnouncementsResult | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：优先回退上次成功下发的缓存，无缓存才走空列表
    return readCache() ?? null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/announcements/`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<AnnouncementsResult>;
    const maxItems =
      typeof data.maxItems === 'number' && data.maxItems > 0 ? data.maxItems : 3;
    const items = Array.isArray(data.items) ? data.items : [];
    const merged = { maxItems, items };
    try {
      // 成功后持久化：后续离线/失败时优先回退本次成功下发的内容
      localStorage.setItem(ANNOUNCEMENT_CACHE_KEY, JSON.stringify(merged));
    } catch {
      /* 缓存失败不影响使用 */
    }
    log.info(`Announcements loaded from server: ${serverUrl} (${items.length} items)`);
    return merged;
  } catch (err) {
    log.warn('Announcements fetch failed, use cache/default: ' + String(err));
    return readCache() ?? null;
  } finally {
    clearTimeout(timer);
  }
}

/** 设置页打开时调用：成功返回服务端公告，失败/未配置优先返回缓存，无缓存返回 null（由调用方回退本地默认） */
export async function fetchAnnouncements(): Promise<AnnouncementsResult | null> {
  return fetchRemote();
}
