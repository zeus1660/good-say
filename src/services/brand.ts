// src/services/brand.ts
// 品牌信息远程下发：优先拉取用户服务器的品牌配置，失败回退本地默认值
import { createLogger } from './log';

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

export const DEFAULT_BRAND_CONFIG: BrandConfig = {
  appName: '妙话·GoodSay',
  tagline: '本地优先的 AI 语音输入助手',
  author: 'liu5xin',
  email: 'liu5xin@139.com',
  website: '',
  copyrightName: '妙话·GoodSay',
  attribution: {
    zh: '妙话·GoodSay v1.0.0 · 基于开源项目 Voconly · 保留原作者 老幸.AI 的 MIT 版权声明 · 不允许二次开发',
    en: 'Miaohua · GoodSay v1.0.0 · Based on open-source Voconly · MIT license retained to original author 老幸.AI · Secondary development not permitted',
  },
  acknowledgment: {
    zh: '感谢 老幸.AI 与开源社区的贡献',
    en: 'Thanks to 老幸.AI and the open-source community',
  },
  logoUrl: '',
};

const BRAND_SERVER_KEY = 'brand.serverUrl';
const BRAND_CACHE_KEY = 'brand.configCache';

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
    localStorage.removeItem(BRAND_CACHE_KEY);
    cached = null;
    void refreshBrandConfig();
  } catch (err) {
    log.warn('setBrandServerUrl failed: ' + String(err));
  }
}

function readCache(): BrandConfig | null {
  try {
    const raw = localStorage.getItem(BRAND_CACHE_KEY);
    if (!raw) return null;
    return mergeConfig(JSON.parse(raw));
  } catch {
    return null;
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

function mergeConfig(data: Partial<BrandConfig>): BrandConfig {
  return {
    ...DEFAULT_BRAND_CONFIG,
    ...data,
    attribution: toBrandText(data.attribution, DEFAULT_BRAND_CONFIG.attribution),
    acknowledgment: toBrandText(data.acknowledgment, DEFAULT_BRAND_CONFIG.acknowledgment),
  };
}

let cached: BrandConfig | null = null;
let inflight: Promise<BrandConfig> | null = null;

async function fetchRemote(): Promise<BrandConfig> {
  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    return readCache() ?? DEFAULT_BRAND_CONFIG;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    const res = await fetch(`${base}/api/brand-config/`, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const data = (await res.json()) as Partial<BrandConfig>;
    const merged = mergeConfig(data);
    try {
      localStorage.setItem(BRAND_CACHE_KEY, JSON.stringify(merged));
    } catch {
      /* 缓存失败不影响使用 */
    }
    log.info('Brand config loaded from server: ' + serverUrl);
    return merged;
  } catch (err) {
    log.warn('Brand config fetch failed, use cache/default: ' + String(err));
    return readCache() ?? DEFAULT_BRAND_CONFIG;
  } finally {
    clearTimeout(timer);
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
