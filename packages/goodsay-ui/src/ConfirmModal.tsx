import { useEffect, useId } from 'react';

export interface ConfirmModalProps {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  onConfirm: () => void;
  onCancel: () => void;
}

export function ConfirmModal({
  isOpen,
  title,
  message,
  confirmText = '确认',
  cancelText = '取消',
  onConfirm,
  onCancel,
}: ConfirmModalProps) {
  const titleId = useId();
  const messageId = useId();

  useEffect(() => {
    if (!isOpen) return undefined;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onCancel();
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onCancel]);

  if (!isOpen) return null;

  return (
    <div className="gs-ui-modal-backdrop" onClick={onCancel}>
      <section
        className="gs-ui-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={messageId}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="gs-ui-modal__header">
          <span className="gs-ui-modal__icon" aria-hidden="true"><WarningIcon /></span>
          <h2 id={titleId} className="gs-ui-modal__title">{title}</h2>
        </header>

        <div className="gs-ui-modal__body">
          <p id={messageId} className="gs-ui-modal__message">{message}</p>
        </div>

        <footer className="gs-ui-modal__footer">
          <button type="button" className="gs-ui-button gs-ui-button--secondary" onClick={onCancel}>
            {cancelText}
          </button>
          <button type="button" className="gs-ui-button gs-ui-button--primary" onClick={onConfirm} autoFocus>
            {confirmText}
          </button>
        </footer>
      </section>
    </div>
  );
}

function WarningIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 3 2.8 19a1.5 1.5 0 0 0 1.3 2.2h15.8a1.5 1.5 0 0 0 1.3-2.2L12 3Z" />
      <path d="M12 9v4m0 3h.01" />
    </svg>
  );
}
