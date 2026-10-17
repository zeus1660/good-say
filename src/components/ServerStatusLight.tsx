// src/components/ServerStatusLight.tsx
// 主页右上角网络状态指示灯：
// - 绿灯 = 联网且所有服务器数据（about/announcement/brand/prompts）拉取成功
// - 红灯 = 断网 / 服务器不可达 / 任一接口拉取失败
// - 灰灯 = 检测中
// 点击灯触发一次完整检查，并展开详情面板展示各项结果。
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  checkServerStatus,
  type LightState,
  type ServerStatusResult,
} from '../services/serverStatus';

export default function ServerStatusLight() {
  const [state, setState] = useState<LightState>('checking');
  const [result, setResult] = useState<ServerStatusResult | null>(null);
  const [open, setOpen] = useState(false);
  const checkingRef = useRef(false);
  const autoCheckedRef = useRef(false);

  const runCheck = useCallback(async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setState('checking');
    try {
      const res = await checkServerStatus();
      setResult(res);
      setState(res.allOk ? 'online' : 'offline');
    } catch (err) {
      setResult(null);
      setState('offline');
    } finally {
      checkingRef.current = false;
    }
  }, []);

  // 启动后自动检查一次
  useEffect(() => {
    if (autoCheckedRef.current) return;
    autoCheckedRef.current = true;
    const timer = setTimeout(() => {
      void runCheck();
    }, 1200);
    return () => clearTimeout(timer);
  }, [runCheck]);

  const dotClass =
    state === 'online'
      ? 'bg-emerald-500 shadow-[0_0_6px_rgba(16,185,129,0.8)]'
      : state === 'offline'
        ? 'bg-red-500 shadow-[0_0_6px_rgba(239,68,68,0.6)]'
        : 'bg-gray-400 animate-pulse';

  const statusText =
    state === 'online' ? '已联网' : state === 'offline' ? '网络异常' : '检测中';

  const toggle = () => {
    setOpen((v) => !v);
    if (state === 'offline' || state === 'checking') {
      void runCheck();
    }
  };

  const timeText = result
    ? new Date(result.updatedAt).toLocaleTimeString()
    : '';

  return (
    <div className="relative">
      <button
        onClick={toggle}
        title={`网络状态：${statusText}（点击检查）`}
        className="w-8 h-8 flex items-center justify-center hover:bg-gray-100 rounded-lg transition-colors cursor-pointer"
      >
        <span className={`w-2.5 h-2.5 rounded-full ${dotClass}`} />
      </button>

      {open && (
        <div className="absolute right-0 top-9 z-50 w-80 bg-white/95 backdrop-blur-xl rounded-xl shadow-lg border border-brand-line/60 overflow-hidden">
          <div className="flex items-center justify-between px-4 py-2.5 bg-brand-mint-soft/40">
            <span className="text-sm font-semibold text-gray-800">网络状态</span>
            <span className={`text-xs font-medium ${state === 'online' ? 'text-emerald-600' : state === 'offline' ? 'text-red-500' : 'text-gray-400'}`}>
              {statusText}
              {timeText && <span className="text-gray-400 ml-1">· {timeText}</span>}
            </span>
          </div>
          <div className="px-4 py-2 max-h-64 overflow-y-auto">
            {result ? (
              <ul className="divide-y divide-gray-100">
                {result.items.map((item) => (
                  <li key={item.key} className="py-2 flex items-start gap-2">
                    <span
                      className={`mt-1.5 w-2 h-2 rounded-full shrink-0 ${item.ok ? 'bg-emerald-500' : 'bg-red-500'}`}
                    />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center justify-between">
                        <span className="text-sm text-gray-700">{item.label}</span>
                        <span className="text-xs text-gray-400">{item.ms}ms</span>
                      </div>
                      <div className="text-xs text-gray-400 truncate" title={item.detail}>
                        {item.detail}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-xs text-gray-400 py-2">暂无检查结果</p>
            )}
          </div>
          <div className="px-4 py-2 border-t border-gray-100">
            <button
              onClick={() => void runCheck()}
              className="w-full py-1.5 text-xs font-medium text-brand bg-brand-mint-soft/60 hover:bg-brand-mint/50 rounded-lg transition-colors"
            >
              立即重新检查
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
