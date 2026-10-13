// src/components/settings/SettingsAnnouncement.tsx
// 公告 Tab：挂载时拉取服务端公告，失败回退空列表（离线可用）
import { useState, useEffect } from 'react';
import {
  fetchAnnouncements,
  type AnnouncementsResult,
  type AnnouncementItem,
} from '../../services/announcement';

interface SettingsAnnouncementProps {
  /** App 启动时预拉取的公告缓存；传入后组件不再自行请求（undefined 时才自拉取） */
  initialData?: AnnouncementsResult | null;
}

export default function SettingsAnnouncement({ initialData }: SettingsAnnouncementProps) {
  // 服务端下发的公告（未启用/失败时为 null，视为无公告）
  const [announcements, setAnnouncements] = useState<AnnouncementsResult | null>(
    initialData === undefined ? null : initialData,
  );
  // 当前查看的公告详情（null = 外层列表）
  const [selectedAnnouncement, setSelectedAnnouncement] = useState<AnnouncementItem | null>(null);

  // Fetch server announcements on mount（仅独立使用、未传入缓存时自拉取）
  useEffect(() => {
    if (initialData !== undefined) return;
    let mounted = true;
    fetchAnnouncements().then((result) => {
      if (mounted) setAnnouncements(result);
    });
    return () => {
      mounted = false;
    };
  }, [initialData]);

  if (!announcements || announcements.items.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center py-16 text-center">
        <div className="w-12 h-12 rounded-xl bg-brand-mint-soft/60 flex items-center justify-center mb-4">
          <svg className="w-6 h-6 text-brand/60" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={1.8}
              d="M15 17h5l-1.405-1.405A2.032 2.032 0 0118 14.158V11a6.002 6.002 0 00-4-5.659V5a2 2 0 10-4 0v.341C7.67 6.165 6 8.388 6 11v3.159c0 .538-.214 1.055-.595 1.436L4 17h5m6 0v1a3 3 0 11-6 0v-1m6 0H9"
            />
          </svg>
        </div>
        <p className="text-sm text-brand/70">暂无公告</p>
      </div>
    );
  }

  return (
    <div>
      <h2 className="text-base font-semibold text-brand-deep mb-4">公告</h2>

      {selectedAnnouncement ? (
        // 公告详情视图
        <div className="rounded-xl border border-gray-100 bg-white/60 backdrop-blur-xl overflow-hidden">
          <div className="px-4 py-3 border-b border-gray-100 flex items-center gap-2">
            <button
              onClick={() => setSelectedAnnouncement(null)}
              className="flex items-center gap-1 text-xs font-medium text-brand/70 hover:text-brand-deep transition-colors"
            >
              <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 19l-7-7 7-7" />
              </svg>
              返回
            </button>
          </div>
          <div className="px-4 py-4">
            <div className="flex items-center justify-between gap-3">
              <p className="font-semibold text-sm text-gray-800">{selectedAnnouncement.title}</p>
              <span className="text-xs text-gray-400 flex-none">{selectedAnnouncement.createdAt}</span>
            </div>
            <div className="mt-3 text-xs text-gray-600 leading-relaxed whitespace-pre-wrap">
              {selectedAnnouncement.content}
            </div>
          </div>
        </div>
      ) : (
        // 外层公告列表：多条标题 + 摘要，点击查看详情
        <div className="rounded-xl border border-gray-100 bg-white/60 backdrop-blur-xl overflow-hidden">
          {announcements.items.map((item: AnnouncementItem, idx: number) => (
            <button
              key={`${item.createdAt}-${idx}`}
              onClick={() => setSelectedAnnouncement(item)}
              className="w-full text-left px-4 py-3 border-b border-gray-100 last:border-b-0 hover:bg-brand-mint-soft/40 transition-colors"
            >
              <div className="flex items-center justify-between gap-3">
                <p className="font-semibold text-sm text-gray-800">{item.title}</p>
                <span className="text-xs text-gray-400 flex-none">{item.createdAt}</span>
              </div>
              <p
                className="text-xs text-gray-600 leading-relaxed mt-1.5"
                style={{
                  display: '-webkit-box',
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: 'vertical',
                  overflow: 'hidden',
                }}
              >
                {item.content}
              </p>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
