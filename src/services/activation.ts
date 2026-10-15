// src/services/activation.ts
// 激活流程前端服务：device_id / 本地激活态 / 在线激活请求均通过 Rust 命令完成，
// 保证 device_id 与激活态持久化在应用配置目录（User Data/activation.json）。

import { invoke } from '../utils/tauri';

/** 本地持久化的激活态（与 Rust activation::ActivationState 对齐） */
export interface ActivationState {
  code: string;
  email: string;
  device_id: string;
  activated_at: string;
  /** 服务端签发的激活凭证（旧版本数据可能缺失，缺省空串） */
  token?: string;
  /** 凭证有效期（ISO 8601，服务端签发） */
  expires_at?: string;
  /** 最近一次成功验活时间（unix 秒字符串，本地记录） */
  last_verified_at?: string;
}

/** 激活服务器统一响应体（与 Rust activation::ActivateResult 对齐） */
export interface ActivateResult {
  ok: boolean;
  message: string;
  /** 服务端签发的激活凭证（新协议返回，缺省空串以兼容旧响应） */
  token?: string;
  /** 凭证有效期（ISO 8601，服务端签发） */
  expires_at?: string;
}

/** 验活结果（与 Rust activation::VerifyResult 对齐） */
export interface VerifyResult {
  ok: boolean;
  message: string;
  /** valid=服务端验活通过；offline_grace=离线宽限放行；其余为失效原因 */
  reason: string;
}

/**
 * 激活服务器 API 基地址（前端展示/参考用，实际请求由 Rust 端发起）。
 * 默认本地开发地址；生产环境请替换为 HTTPS 域名，例如 https://api.example.com
 */
export const ACTIVATION_API_BASE_URL = 'https://www.good-say.com';

/** 激活码归一化：trim + 大写 + 去除连字符与空格（与服务端保持一致） */
export function normalizeCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[-\s]+/g, '');
}

/** 邮箱归一化：trim + 小写（与服务端保持一致） */
export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** 获取（或首次生成并持久化）设备 ID（UUID） */
export function ensureDeviceId(): Promise<string> {
  return invoke<string>('ensure_device_id');
}

/** 读取本地激活态；未激活返回 null */
export function getActivationState(): Promise<ActivationState | null> {
  return invoke<ActivationState | null>('get_activation_state');
}

/** 激活成功后持久化本地激活态 */
export function saveActivationState(state: ActivationState): Promise<void> {
  return invoke<void>('save_activation_state', { state });
}

/** 在线激活/续验：POST {code, email, device_id} */
export function activateOnline(code: string, email: string, deviceId: string): Promise<ActivateResult> {
  return invoke<ActivateResult>('activate_online', { code, email, deviceId });
}

/** 启动验活：Rust 端携带本地凭证调服务端验活，返回验活结果（valid / offline_grace / 失效原因） */
export function verifyActivation(): Promise<VerifyResult> {
  return invoke<VerifyResult>('verify_activation');
}

/** 试用模式状态（与 Rust activation::TrialState 对齐） */
export interface TrialState {
  enabled: boolean;
  used: number;
}

/** 试用模式允许的最大语音输入次数（与 Rust TRIAL_MAX_USES 对齐） */
export const TRIAL_MAX_USES = 8;

/** 读取试用模式状态；未启用时返回 { enabled: false, used: 0 } */
export function getTrialState(): Promise<TrialState> {
  return invoke<TrialState>('get_trial_state');
}

/** 进入试用模式（enabled=true、used=0） */
export function enterTrial(): Promise<TrialState> {
  return invoke<TrialState>('enter_trial');
}

/** 消耗一次试用配额（Rust 层唯一计数点；前端一般不直接调用） */
export function consumeTrialQuota(): Promise<TrialState> {
  return invoke<TrialState>('consume_trial_quota');
}

/** 清除试用标记（激活成功后由 App 调用） */
export function clearTrial(): Promise<void> {
  return invoke<void>('clear_trial');
}

/** 注销激活：清除本地激活态与试用标记（注销后需重新激活） */
export function deactivate(): Promise<void> {
  return invoke<void>('deactivate');
}
