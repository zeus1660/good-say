// src/services/network.ts
// 网络状态检测：打开语音输入时提示当前网络连接状态
import { createLogger } from './log';
import { getBrandServerUrl } from './brand';

const log = createLogger('network');

export type NetworkStatus = 'online' | 'offline';

const PROBE_TIMEOUT_MS = 2500;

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

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const base = serverUrl.replace(/\/+$/, '');
    await fetch(`${base}/api/about-config/`, { signal: controller.signal });
    log.info('Network status: online (brand server reachable)');
    return 'online';
  } catch (err) {
    log.warn('Network status: offline (brand server probe failed): ' + String(err));
    return 'offline';
  } finally {
    clearTimeout(timer);
  }
}
