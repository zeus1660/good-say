import { useEffect, useId, useState } from 'react';

export interface MeetingMetaModalProps {
  isOpen: boolean;
  required: boolean;
  title: string;
  description?: string;
  field1Label?: string;
  field2Label?: string;
  initialTopic?: string;
  initialParticipants?: string;
  confirmText?: string;
  cancelText?: string;
  onConfirm: (topic: string, participants: string) => void;
  onCancel: () => void;
}

export function MeetingMetaModal({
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
  const titleId = useId();
  const descriptionId = useId();
  const topicId = useId();
  const participantsId = useId();

  useEffect(() => {
    if (isOpen) {
      setTopic(initialTopic);
      setParticipants(initialParticipants);
    }
  }, [isOpen, initialTopic, initialParticipants]);

  useEffect(() => {
    if (!isOpen) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  const topicEmpty = !topic.trim();
  const participantsEmpty = !participants.trim();
  const canSubmit = !required || (!topicEmpty && !participantsEmpty);

  return (
    <div className="gs-ui-modal-backdrop" onClick={onCancel}>
      <section
        className="gs-ui-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="gs-ui-modal__header">
          <span className="gs-ui-modal__icon" aria-hidden="true"><PersonIcon /></span>
          <h2 id={titleId} className="gs-ui-modal__title">{title}</h2>
        </header>

        <div className="gs-ui-modal__body gs-ui-form">
          {description && <p id={descriptionId} className="gs-ui-modal__description">{description}</p>}
          <div className="gs-ui-form__field">
            <label className="gs-field-label" htmlFor={topicId}>{field1Label}</label>
            <input
              id={topicId}
              className="gs-form-control gs-form-control--compact"
              type="text"
              value={topic}
              onChange={(event) => setTopic(event.target.value)}
              placeholder="如：Q3 产品规划评审会"
              spellCheck={false}
              autoFocus
            />
            {required && topicEmpty && <p className="gs-ui-form__error">请填写{field1Label}</p>}
          </div>
          <div className="gs-ui-form__field">
            <label className="gs-field-label" htmlFor={participantsId}>{field2Label}</label>
            <input
              id={participantsId}
              className="gs-form-control gs-form-control--compact"
              type="text"
              value={participants}
              onChange={(event) => setParticipants(event.target.value)}
              placeholder="如：张三、李四、王五（逗号分隔）"
              spellCheck={false}
            />
            {required && participantsEmpty && <p className="gs-ui-form__error">请填写{field2Label}</p>}
          </div>
        </div>

        <footer className="gs-ui-modal__footer">
          <button type="button" className="gs-ui-button gs-ui-button--secondary" onClick={onCancel}>
            {cancelText}
          </button>
          <button
            type="button"
            className="gs-ui-button gs-ui-button--primary"
            onClick={() => onConfirm(topic.trim(), participants.trim())}
            disabled={!canSubmit}
          >
            {confirmText}
          </button>
        </footer>
      </section>
    </div>
  );
}

function PersonIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21a8 8 0 0 1 16 0" />
    </svg>
  );
}
