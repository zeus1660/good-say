// src/services/network.ts
// 网络状态检测：打开语音输入时提示当前网络连接状态
import { invoke } from '@tauri-apps/api/core';
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('network');

export type NetworkStatus = 'online' | 'offline';

const PROBE_TIMEOUT_MS = 5000;

/**
 * 检测当前网络状态。
 * 1. 系统离线（navigator.onLine === false）→ 立即判定 offline；
 * 2. 配置了品牌服务器地址时，做一次快速请求探测可达性（请求能发出即视为在线，
 *    不关心 HTTP 状态码，404/500 同样说明网络已连通）；
 * 3. 未配置品牌服务器时，以系统网络状态为准，不发起外部请求。
 */
export async function checkNetworkStatus(): Promise<NetworkStatus> {
  if (typeof navigator === 'undefined') {
    return 'offline';
  }
  if (navigator.onLine === false) {
    log.info('Network status: offline (navigator.onLine)');
    return 'offline';
  }

  const serverUrl = getBrandServerUrl();
  if (!serverUrl) {
    log.info('Network status: online (no brand server configured, use system state)');
    return 'online';
  }

  const base = serverUrl.replace(/\/+$/, '');

  // 优先 Rust 原生探测（Tauri 环境）：绕开 WebView CORS / ATS / no-cors 支持限制。
  // 非 Tauri 环境（invoke 不可用）返回 null，回退下方 fetch 双探测。
  const rustResult = await probeViaRust(serverUrl);
  if (rustResult !== null) return rustResult;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(`${base}/api/about-config/`, { signal: controller.signal });
    log.info('Network status: online (brand server reachable)');
    return 'online';
  } catch (err) {
    log.warn('Network status: cors probe failed, retry with no-cors: ' + String(err));
  } finally {
    clearTimeout(timer);
  }

  // 第二次探测：no-cors 模式（不读取响应，仅验证 TCP/TLS 可达；
  // opaque response 不会因缺少 Access-Control-Allow-Origin 被浏览器拦截）。
  // 服务器可达（即使 CORS 头缺失）即视为 online。
  const controller2 = new AbortController();
  const timer2 = setTimeout(() => controller2.abort(), PROBE_TIMEOUT_MS);
  try {
    await fetch(`${base}/api/about-config/`, { mode: 'no-cors', signal: controller2.signal });
    log.info('Network status: online (brand server reachable via no-cors probe)');
    return 'online';
  } catch (err2) {
    log.warn('Network status: offline (no-cors probe failed too): ' + String(err2));
    return 'offline';
  } finally {
    clearTimeout(timer2);
  }
}

// ============================================================================
// Rust 原生探测（Tauri 环境）：绕开 WebView CORS / ATS / no-cors 支持限制
// ============================================================================

async function probeViaRust(serverUrl: string): Promise<NetworkStatus | null> {
  const base = serverUrl.replace(/\/+$/, '');
  try {
    const ok = await invoke<boolean>('probe_brand_server', { url: base });
    if (ok) {
      log.info('Network status: online (brand server reachable via rust probe)');
      return 'online';
    }
    log.warn('Network status: rust probe reported unreachable');
    return 'offline';
  } catch (err) {
    log.warn('Network status: rust probe unavailable, fallback to fetch: ' + String(err));
    return null;
  }
}

// ============================================================================
// 常驻网络状态（启动时检测一次 + online/offline 事件监听更新 + 离线自动重试）
// ============================================================================

let cachedStatus: NetworkStatus | null = null;
const RETRY_INTERVAL_MS = 30000;
let retryTimer: ReturnType<typeof setTimeout> | null = null;

/** 离线后自动重试：仅当系统在线但品牌服务器探测失败时，30s 后再探测，直到恢复 */
function scheduleRetry() {
  if (retryTimer !== null) clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    retryTimer = null;
    const s = await checkNetworkStatus();
    if (s !== cachedStatus) setStatus(s);
    if (s === 'offline' && typeof navigator !== 'undefined' && navigator.onLine !== false) {
      scheduleRetry();
    }
  }, RETRY_INTERVAL_MS);
}
let detectPromise: Promise<NetworkStatus> | null = null;
const listeners = new Set<(s: NetworkStatus) => void>();

function setStatus(s: NetworkStatus) {
  cachedStatus = s;
  listeners.forEach((cb) => cb(s));
}

/** 获取缓存的网络状态（未检测过返回 null） */
export function getCachedNetworkStatus(): NetworkStatus | null {
  return cachedStatus;
}

/** 订阅网络状态变化；返回取消订阅函数。订阅时会立即回调一次当前缓存值（若有）。 */
export function subscribeNetworkStatus(cb: (s: NetworkStatus) => void): () => void {
  listeners.add(cb);
  if (cachedStatus !== null) cb(cachedStatus);
  return () => listeners.delete(cb);
}

/** 外部（window online/offline 事件等）直接更新常驻状态 */
export function setNetworkStatus(s: NetworkStatus) {
  setStatus(s);
}

/** 仅执行一次网络检测并缓存（App 启动时调用；后续点击对话不再触发探测） */
export async function detectNetworkStatusOnce(): Promise<NetworkStatus> {
  if (cachedStatus !== null) return cachedStatus;
  if (detectPromise) return detectPromise;
  detectPromise = checkNetworkStatus()
    .then((s) => {
      setStatus(s);
      // 启动探测失败时安排自动重试，避免一次瞬时失败导致整个会话误报离线
      if (s === 'offline' && typeof navigator !== 'undefined' && navigator.onLine !== false) {
        scheduleRetry();
      }
      return s;
    })
    .finally(() => {
      detectPromise = null;
    });
  return detectPromise;
}
