// src/services/configStore.ts
// 服务端下发配置落库（rusqlite config_kv 表）：about/brand/announcement 原样 JSON 存取。
// 客户端不再内置硬编码默认值，只保留服务端最后一次下发数据，直接读写本地数据库。
import { invoke } from '../utils/tauri';
import { createLogger } from './log';

const log = createLogger('configStore');

export type ConfigKey = 'about' | 'brand' | 'announcement';

/** 读取最后一次服务端下发的配置（DB 中不存在或解析失败返回 null） */
export async function loadConfig<T>(key: ConfigKey): Promise<T | null> {
  try {
    const all = await invoke<Array<[string, string]>>('load_app_config');
    const hit = all.find(([k]) => k === key);
    if (!hit) return null;
    return JSON.parse(hit[1]) as T;
  } catch (err) {
    log.warn(`loadConfig(${key}) failed: ` + String(err));
    return null;
  }
}

/** 写入服务端最新下发配置（原样 JSON 落库，覆盖旧值） */
export async function saveConfig(key: ConfigKey, value: unknown): Promise<void> {
  try {
    await invoke('save_app_config', { entries: [[key, JSON.stringify(value)]] });
  } catch (err) {
    log.warn(`saveConfig(${key}) failed: ` + String(err));
  }
}

/** 清空指定配置（缺省清空全部） */
export async function clearConfig(key?: ConfigKey): Promise<void> {
  try {
    await invoke('clear_app_config', { keys: key ? [key] : undefined });
  } catch (err) {
    log.warn(`clearConfig(${key ?? 'all'}) failed: ` + String(err));
  }
}
