import { createContext, useCallback, useContext, useState } from 'react';
import type { ReactNode } from 'react';

export type ToastType = 'success' | 'info' | 'warning' | 'error';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastMessage {
  id: string;
  type: ToastType;
  title: string;
  description?: string;
  action?: ToastAction;
}

interface ToastContextValue {
  toasts: ToastMessage[];
  showToast: (toast: Omit<ToastMessage, 'id'>) => void;
  dismissToast: (id: string) => void;
}

export interface ToastProviderProps {
  children?: ReactNode;
  /** How long a toast stays visible. Set to 0 to disable automatic dismissal. */
  autoDismissMs?: number;
  closeLabel?: string;
}

const ToastContext = createContext<ToastContextValue | null>(null);

export function ToastProvider({
  children,
  autoDismissMs = 3000,
  closeLabel = '关闭通知',
}: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastMessage[]>([]);

  const showToast = useCallback((toast: Omit<ToastMessage, 'id'>) => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    setToasts((current) => [...current, { ...toast, id }]);

    if (autoDismissMs > 0) {
      window.setTimeout(() => {
        setToasts((current) => current.filter((item) => item.id !== id));
      }, autoDismissMs);
    }
  }, [autoDismissMs]);

  const dismissToast = useCallback((id: string) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  return (
    <ToastContext.Provider value={{ toasts, showToast, dismissToast }}>
      {children}
      <ToastContainer toasts={toasts} onDismiss={dismissToast} closeLabel={closeLabel} />
    </ToastContext.Provider>
  );
}

export function useToast() {
  const context = useContext(ToastContext);
  if (!context) {
    throw new Error('useToast must be used within a ToastProvider');
  }
  return context;
}

function ToastContainer({
  toasts,
  onDismiss,
  closeLabel,
}: {
  toasts: ToastMessage[];
  onDismiss: (id: string) => void;
  closeLabel: string;
}) {
  if (toasts.length === 0) return null;

  return (
    <div className="gs-ui-toast-stack" aria-live="polite" aria-relevant="additions text">
      {toasts.map((toast) => (
        <article
          key={toast.id}
          className={`gs-ui-toast gs-ui-toast--${toast.type}`}
          role={toast.type === 'error' ? 'alert' : 'status'}
        >
          <span className="gs-ui-toast__icon" aria-hidden="true">
            <ToastIcon type={toast.type} />
          </span>

          <div className="gs-ui-toast__content">
            <p className="gs-ui-toast__title">{toast.title}</p>
            {toast.description && <p className="gs-ui-toast__description">{toast.description}</p>}
            {toast.action && (
              <button
                type="button"
                className="gs-ui-toast__action"
                onClick={() => {
                  toast.action?.onClick();
                  onDismiss(toast.id);
                }}
              >
                {toast.action.label}
              </button>
            )}
          </div>

          <button
            type="button"
            className="gs-ui-toast__close"
            aria-label={closeLabel}
            onClick={() => onDismiss(toast.id)}
          >
            <CloseIcon />
          </button>
        </article>
      ))}
    </div>
  );
}

function ToastIcon({ type }: { type: ToastType }) {
  if (type === 'success') {
    return <svg viewBox="0 0 24 24"><path d="m5 13 4 4L19 7" /></svg>;
  }
  if (type === 'info') {
    return <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-8h.01" /></svg>;
  }
  if (type === 'warning') {
    return <svg viewBox="0 0 24 24"><path d="M12 3 2.8 19a1.5 1.5 0 0 0 1.3 2.2h15.8a1.5 1.5 0 0 0 1.3-2.2L12 3Z" /><path d="M12 9v4m0 3h.01" /></svg>;
  }
  return <svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}

function CloseIcon() {
  return <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18" /></svg>;
}
