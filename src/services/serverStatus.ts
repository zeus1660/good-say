// src/services/serverStatus.ts
// 网络状态检查服务：供右上角状态灯使用。
// 检查链路 = navigator.onLine + Rust probe（TCP/TLS 连通）+ 四个服务端接口全量拉取。
// 接口拉取走 Rust reqwest（fetch_remote_json，与 updater 同网络栈），
// 成功数据按原配置体系落库（config_kv / localStorage），与各页面正常拉取路径等效。
import { createLogger } from './log';
import { invoke } from '../utils/tauri';
import { getBrandServerUrl } from './brand';
import { saveConfig, type ConfigKey } from './configStore';

const log = createLogger('serverStatus');

export interface ServerCheckItem {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface ServerStatusResult {
  online: boolean; // navigator.onLine
  serverReachable: boolean; // Rust 连通探测
  items: ServerCheckItem[];
  updatedAt: number;
  allOk: boolean;
}

/** 状态灯三态 */
export type LightState = 'checking' | 'online' | 'offline';

interface EndpointDef {
  key: ConfigKey | 'prompts';
  label: string;
  path: string;
  timeoutMs: number;
}

const ENDPOINTS: EndpointDef[] = [
  { key: 'about', label: '关于配置', path: '/api/about-config/', timeoutMs: 8000 },
  { key: 'announcement', label: '公告', path: '/api/announcements/', timeoutMs: 8000 },
  { key: 'brand', label: '品牌配置', path: '/api/brand-config/', timeoutMs: 8000 },
  { key: 'prompts', label: '官方提示词', path: '/api/prompts/?lang=zh', timeoutMs: 8000 },
];

const PROMPTS_CACHE_KEY = 'prompts.cache.zh';

/** 执行一次完整网络状态检查（连通探测 + 所有服务器数据拉取并落库） */
export async function checkServerStatus(): Promise<ServerStatusResult> {
  const online = typeof navigator !== 'undefined' ? navigator.onLine : false;
  const serverUrl = getBrandServerUrl();
  const items: ServerCheckItem[] = [];
  let serverReachable = false;

  if (!serverUrl) {
    items.push({
      key: 'probe',
      label: '服务器地址',
      ok: false,
      detail: '未配置服务地址（serverUrl）',
      ms: 0,
    });
    return { online, serverReachable, items, updatedAt: Date.now(), allOk: false };
  }

  // 1) Rust 连通探测（不关心 HTTP 状态码，只验证 TCP/TLS）
  const base = serverUrl.replace(/\/+$/, '');
  const tProbe = Date.now();
  try {
    serverReachable = await invoke<boolean>('probe_brand_server', { url: base });
    items.push({
      key: 'probe',
      label: '服务器连通',
      ok: serverReachable,
      detail: serverReachable ? 'TCP/TLS 已连通' : '无法建立连接',
      ms: Date.now() - tProbe,
    });
  } catch (err) {
    items.push({
      key: 'probe',
      label: '服务器连通',
      ok: false,
      detail: String(err),
      ms: Date.now() - tProbe,
    });
  }

  // 2) 全量拉取服务端数据（失败不中断，逐项记录）
  for (const ep of ENDPOINTS) {
    const t = Date.now();
    const url = `${base}${ep.path}`;
    try {
      const raw = await invoke<string>('fetch_remote_json', { url, timeoutMs: ep.timeoutMs });
      const data = JSON.parse(raw);
      if (ep.key === 'prompts') {
        try {
          localStorage.setItem(PROMPTS_CACHE_KEY, JSON.stringify(data));
        } catch {
          /* 缓存失败不影响检查结果 */
        }
      } else {
        await saveConfig(ep.key, data);
      }
      items.push({ key: ep.key, label: ep.label, ok: true, detail: '服务端下发成功', ms: Date.now() - t });
      log.info(`[Status] ${ep.key} ok ${url} ${Date.now() - t}ms`);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      items.push({ key: ep.key, label: ep.label, ok: false, detail: detail || String(err), ms: Date.now() - t });
      log.warn(`[Status] ${ep.key} failed ${url} ${Date.now() - t}ms: ${detail}`);
    }
  }

  const allOk = online && serverReachable && items.every((i) => i.ok);
  return { online, serverReachable, items, updatedAt: Date.now(), allOk };
}
