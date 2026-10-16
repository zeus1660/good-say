import { useEffect, useState } from 'react';

interface MeetingMetaModalProps {
  isOpen: boolean;
  /** 弹窗用途：true=生成报告前补填（必填校验），false=提前编辑元信息（可留空） */
  required: boolean;
  title: string;
  description?: string;
  /** 元信息字段1标签（按场景变化：会议→会议主题、课程→课程名、讲座→讲座主题、其他→自定义名称） */
  field1Label?: string;
  /** 元信息字段2标签（按场景变化：会议→参会人员、课程→讲师、讲座→主讲人、其他→备注） */
  field2Label?: string;
  initialTopic?: string;
  initialParticipants?: string;
  confirmText?: string;
  cancelText?: string;
  onConfirm: (topic: string, participants: string) => void;
  onCancel: () => void;
}

/**
 * 会议报告元信息编辑弹窗（自定义组件，禁止原生 confirm/alert）。
 *
 * 用于：① 会前/会中提前编辑报告元信息（会议主题/参会人员，持久化到配置）；
 * ② 生成会议总结报告时关键元信息为空，弹窗补填后再生成。
 * 风格对齐 ConfirmModal：backdrop-blur 遮罩、brand-mint 主题、Escape/遮罩关闭。
 */
export default function MeetingMetaModal({
  isOpen,
  required,
  title,
  description,
  field1Label = '会议主题',
  field2Label = '参会人员',
  initialTopic = '',
  initialParticipants = '',
  confirmText = '保存',
  cancelText = '取消',
  onConfirm,
  onCancel,
}: MeetingMetaModalProps) {
  const [topic, setTopic] = useState(initialTopic);
  const [participants, setParticipants] = useState(initialParticipants);

  // 每次打开时同步外部初始值（避免上次编辑残留）
  useEffect(() => {
    if (isOpen) {
      setTopic(initialTopic);
      setParticipants(initialParticipants);
    }
  }, [isOpen, initialTopic, initialParticipants]);

  // Handle Escape key to close modal
  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const topicEmpty = !topic.trim();
  const participantsEmpty = !participants.trim();
  const canSubmit = !required || (!topicEmpty && !participantsEmpty);

  return (
    <div
      className="fixed inset-0 bg-gray-900/50 backdrop-blur-sm flex items-center justify-center z-50 animate-fade-in"
      onClick={onCancel}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="meeting-meta-modal-title"
        className="bg-brand-mint-soft/80 backdrop-blur-xl rounded-2xl shadow-xl w-full max-w-md mx-4 animate-scale-in border border-brand-line/60"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-gray-100">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-full bg-white/70 flex items-center justify-center">
              <svg className="w-5 h-5 text-brand/70" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={1.5} d="M16 7a4 4 0 11-8 0 4 4 0 018 0zM12 14a7 7 0 00-7 7h14a7 7 0 00-7-7z" />
              </svg>
            </div>
            <h3 id="meeting-meta-modal-title" className="text-base font-semibold text-gray-800">
              {title}
            </h3>
          </div>
        </div>

        {/* Content */}
        <div className="px-6 py-5 space-y-4">
          {description && (
            <p className="text-xs text-brand/70 leading-relaxed">{description}</p>
          )}
          <div>
            <label htmlFor="meeting-meta-topic" className="block text-xs font-medium text-brand/80 mb-1.5">
              {field1Label}
            </label>
            <input
              id="meeting-meta-topic"
              type="text"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="如：Q3 产品规划评审会"
              spellCheck={false}
              autoFocus
              className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
            />
            {required && topicEmpty && (
              <p className="mt-1 text-[10px] text-red-500">生成报告需要填写{field1Label}</p>
            )}
          </div>
          <div>
            <label htmlFor="meeting-meta-participants" className="block text-xs font-medium text-brand/80 mb-1.5">
              {field2Label}
            </label>
            <input
              id="meeting-meta-participants"
              type="text"
              value={participants}
              onChange={(e) => setParticipants(e.target.value)}
              placeholder="如：张三、李四、王五（逗号分隔）"
              spellCheck={false}
              className="w-full px-3 py-2.5 text-sm text-gray-800 bg-white/80 border border-brand-line/60 rounded-lg outline-none focus:border-brand-mint placeholder:text-gray-300"
            />
            {required && participantsEmpty && (
              <p className="mt-1 text-[10px] text-red-500">生成报告需要填写{field2Label}</p>
            )}
          </div>
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-gray-100 flex justify-end gap-3">
          <button
            onClick={onCancel}
            className="px-5 py-2.5 text-sm font-medium text-brand bg-white/70 hover:bg-gray-200 rounded-lg transition-all duration-200 active:scale-95"
          >
            {cancelText}
          </button>
          <button
            onClick={() => onConfirm(topic.trim(), participants.trim())}
            disabled={!canSubmit}
            className="px-5 py-2.5 text-sm font-medium text-brand-deep bg-brand-mint-soft hover:bg-brand-mint/70 rounded-lg transition-all duration-200 active:scale-95 disabled:opacity-50"
          >
            {confirmText}
          </button>
        </div>
      </div>
    </div>
  );
}
