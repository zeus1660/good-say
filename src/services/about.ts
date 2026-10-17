// src/services/about.ts
// 关于页信息远程下发：打开 AboutModal 时拉取，成功后原样落库（config_kv），
// 失败/离线回退数据库里最后一次下发数据；无数据返回 null（由调用方空占位）。
// 不再有内置硬编码默认值（DEFAULT_ABOUT_CONFIG 已删除）。
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';
import { loadConfig, saveConfig } from './configStore';
import { invoke } from '../utils/tauri';

const log = createLogger('about');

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
  /** 版权声明小字（致谢下方；服务端下发） */
  attribution: string;
}

async function fetchRemote(): Promise<AboutConfig | null> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：直接读数据库里最后一次下发数据
    return loadConfig<AboutConfig>('about');
  }

  const startedAt = Date.now();
  const url = `${serverUrl.replace(/\/+$/, '')}/api/about-config/`;
  try {
    // 经 Rust reqwest 拉取（与 updater 同网络栈，规避 WebKit fetch 问题）
    const raw = await invoke<string>('fetch_remote_json', { url, timeoutMs: 8000 });
    const data = JSON.parse(raw) as Partial<AboutConfig>;
    // 成功后原样落库（只保留服务端最后一次下发数据），后续离线/失败时从 DB 读取
    await saveConfig('about', data);
    log.info('About config loaded from server (rust): ' + serverUrl);
    return data as AboutConfig;
  } catch (err) {
    const name = err instanceof Error ? err.name : typeof err;
    log.warn(`About fetch failed: url=${url} name=${name} msg=${String(err)} ms=${Date.now() - startedAt} online=${typeof navigator !== 'undefined' ? navigator.onLine : '?'}`);
    return loadConfig<AboutConfig>('about');
  }
}

/** 打开 AboutModal 时调用：成功返回服务端配置，失败/未下发返回 DB 缓存，无缓存返回 null */
export async function fetchAboutConfig(): Promise<AboutConfig | null> {
  return fetchRemote();
}
