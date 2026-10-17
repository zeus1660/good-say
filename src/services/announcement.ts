// src/services/announcement.ts
// 公告远程下发：设置页打开时拉取，成功后原样落库（config_kv），
// 失败/超时回退数据库里最后一次下发数据，无数据返回 null（由调用方显示空态）。
// 不再有内置硬编码默认值（DEFAULT_ANNOUNCEMENTS 已删除）。
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';
import { loadConfig, saveConfig } from './configStore';
import { invoke } from '../utils/tauri';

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

async function fetchRemote(): Promise<AnnouncementsResult | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：直接读数据库里最后一次下发数据
    return loadConfig<AnnouncementsResult>('announcement');
  }

  const startedAt = Date.now();
  const url = `${serverUrl.replace(/\/+$/, '')}/api/announcements/`;
  try {
    // 经 Rust reqwest 拉取（与 updater 同网络栈，规避 WebKit fetch 问题）
    const raw = await invoke<string>('fetch_remote_json', { url, timeoutMs: 8000 });
    const data = JSON.parse(raw) as Partial<AnnouncementsResult>;
    const maxItems =
      typeof data.maxItems === 'number' && data.maxItems > 0 ? data.maxItems : 3;
    const items = Array.isArray(data.items) ? data.items : [];
    const merged = { maxItems, items };
    // 成功后原样落库（只保留服务端最后一次下发数据），后续离线/失败时从 DB 读取
    await saveConfig('announcement', merged);
    log.info(`Announcements loaded from server (rust): ${serverUrl} (${items.length} items)`);
    return merged;
  } catch (err) {
    const name = err instanceof Error ? err.name : typeof err;
    log.warn(`Announcements fetch failed: url=${url} name=${name} msg=${String(err)} ms=${Date.now() - startedAt} online=${typeof navigator !== 'undefined' ? navigator.onLine : '?'}`);
    return loadConfig<AnnouncementsResult>('announcement');
  }
}

/** 设置页打开时调用：成功返回服务端公告，失败/未下发返回 DB 缓存，无缓存返回 null（由调用方显示空态） */
export async function fetchAnnouncements(): Promise<AnnouncementsResult | null> {
  return fetchRemote();
}
