// src/services/brand.ts
// 品牌信息远程下发：优先拉取用户服务器的品牌配置，成功后原样落库（config_kv），
// 失败/离线回退数据库里最后一次下发数据；无数据返回空占位。
// 不再有内置硬编码默认值（DEFAULT_BRAND_CONFIG 已删除）。
import { createLogger } from './log';
import { clearConfig, loadConfig, saveConfig } from './configStore';
import { invoke } from '../utils/tauri';

const log = createLogger('brand');

export interface BrandText {
  zh: string;
  en: string;
}

export interface BrandConfig {
  /** 产品名（显示在标题/关于页） */
  appName: string;
  /** 标语 */
  tagline: string;
  /** 作者 */
  author: string;
  /** 联系邮箱 */
  email: string;
  /** 官网/主页地址（空则隐藏入口，后续可配置为官网而非仓库） */
  website: string;
  /** 版权行署名 */
  copyrightName: string;
  /** 致谢/版权声明（按语言） */
  attribution: BrandText;
  /** 致谢说明 */
  acknowledgment: BrandText;
  /** 远程 logo 地址（空则用本地 /logo.png） */
  logoUrl: string;
}

/** 空占位（非硬编码文案）：数据库无下发数据时使用，展示层按空值隐藏 */
export const EMPTY_BRAND_CONFIG: BrandConfig = {
  appName: '',
  tagline: '',
  author: '',
  email: '',
  website: '',
  copyrightName: '',
  attribution: { zh: '', en: '' },
  acknowledgment: { zh: '', en: '' },
  logoUrl: '',
};

const BRAND_SERVER_KEY = 'brand.serverUrl';

/** 默认品牌服务器地址（本机开发环境；生产环境在此改为正式服务器地址） */
export const DEFAULT_BRAND_SERVER_URL = 'https://www.good-say.com';

/** 品牌服务器地址（本地持久化覆盖优先；未配置时使用内置默认地址，无需用户填写） */
export function getBrandServerUrl(): string {
  try {
    return localStorage.getItem(BRAND_SERVER_KEY)?.trim() || DEFAULT_BRAND_SERVER_URL;
  } catch {
    return DEFAULT_BRAND_SERVER_URL;
  }
}

export function setBrandServerUrl(url: string): void {
  try {
    localStorage.setItem(BRAND_SERVER_KEY, url.trim());
    // 切换服务器后清除数据库中的旧品牌配置，避免展示上一台服务器的数据
    void clearConfig('brand');
    cached = null;
    void refreshBrandConfig();
  } catch (err) {
    log.warn('setBrandServerUrl failed: ' + String(err));
  }
}

/** 兼容服务端字符串/对象两种下发格式：字符串同时作为 zh/en，对象按语言取值 */
function toBrandText(value: unknown, fallback: BrandText): BrandText {
  if (typeof value === 'string' && value.trim()) {
    return { zh: value, en: value };
  }
  if (value && typeof value === 'object') {
    const obj = value as Partial<BrandText>;
    return {
      zh: typeof obj.zh === 'string' ? obj.zh : fallback.zh,
      en: typeof obj.en === 'string' ? obj.en : fallback.en,
    };
  }
  return fallback;
}

/** 规范化下发数据：仅做结构补全（空占位），不注入任何硬编码文案 */
function normalizeConfig(data: Partial<BrandConfig>): BrandConfig {
  return {
    ...EMPTY_BRAND_CONFIG,
    ...data,
    attribution: toBrandText(data.attribution, EMPTY_BRAND_CONFIG.attribution),
    acknowledgment: toBrandText(data.acknowledgment, EMPTY_BRAND_CONFIG.acknowledgment),
  };
}

let cached: BrandConfig | null = null;
let inflight: Promise<BrandConfig> | null = null;

async function fetchRemote(): Promise<BrandConfig> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    // 未启用远程下发：直接读数据库里最后一次下发数据
    return (await loadConfig<BrandConfig>('brand')) ?? EMPTY_BRAND_CONFIG;
  }

  const startedAt = Date.now();
  const url = `${serverUrl.replace(/\/+$/, '')}/api/brand-config/`;
  try {
    // 经 Rust reqwest 拉取（与 updater 同网络栈，规避 WebKit fetch 问题）
    const raw = await invoke<string>('fetch_remote_json', { url, timeoutMs: 3000 });
    const data = JSON.parse(raw) as Partial<BrandConfig>;
    const merged = normalizeConfig(data);
    // 成功后原样落库（只保留服务端最后一次下发数据）
    await saveConfig('brand', merged);
    log.info('Brand config loaded from server (rust): ' + serverUrl);
    return merged;
  } catch (err) {
    const name = err instanceof Error ? err.name : typeof err;
    log.warn(`Brand fetch failed: url=${url} name=${name} msg=${String(err)} ms=${Date.now() - startedAt} online=${typeof navigator !== 'undefined' ? navigator.onLine : '?'}`);
    return (await loadConfig<BrandConfig>('brand')) ?? EMPTY_BRAND_CONFIG;
  }
}

/** 主动刷新品牌配置 */
export function refreshBrandConfig(): Promise<BrandConfig> {
  if (!inflight) {
    inflight = fetchRemote()
      .then((cfg) => {
        cached = cfg;
        inflight = null;
        return cfg;
      })
      .catch((err) => {
        inflight = null;
        throw err;
      });
  }
  return inflight;
}

/** 获取品牌配置（已缓存则直接返回） */
export function getBrandConfig(): Promise<BrandConfig> {
  if (cached) return Promise.resolve(cached);
  return refreshBrandConfig();
}
