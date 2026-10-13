// src/services/announcement.ts
// 公告远程下发：设置页打开时拉取，失败回退空列表（离线可用）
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

async function fetchRemote(): Promise<AnnouncementsResult | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：直接走本地默认（无公告）
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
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
    log.info(`Announcements loaded from server: ${serverUrl} (${items.length} items)`);
    return { maxItems, items };
  } catch (err) {
    log.warn('Announcements fetch failed, use local default: ' + String(err));
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 设置页打开时调用：成功返回服务端公告，失败/未配置返回 null（由调用方回退本地默认） */
export async function fetchAnnouncements(): Promise<AnnouncementsResult | null> {
  return fetchRemote();
}
