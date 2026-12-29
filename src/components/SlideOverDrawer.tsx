import React, { useEffect, useId, useRef } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

export interface SlideOverDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  titleId?: string;
  ariaLabel?: string;
  widthClass?: string;
  disableClose?: boolean;
  backdropClassName?: string;
  panelClassName?: string;
  children: React.ReactNode;
}

export interface UseDialogA11yOptions {
  isOpen: boolean;
  onClose: () => void;
  disableClose?: boolean;
}

/**
 * Shared accessibility hook for existing slide-over drawers: enforces Escape-key
 * dismissal, Tab focus trapping within the returned panelRef, and focus restoration.
 */
export function useDialogA11y({ isOpen, onClose, disableClose = false }: UseDialogA11yOptions) {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;

    const focusTimer = window.setTimeout(() => {
      const panel = panelRef.current;
      if (!panel) return;
      const firstFocusable = panel.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      if (firstFocusable) {
        firstFocusable.focus();
      } else {
        panel.focus();
      }
    }, 0);

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!disableClose) {
          e.stopPropagation();
          onClose();
        }
        return;
      }

      if (e.key === 'Tab' && panelRef.current) {
        const focusables = Array.from(
          panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
        ).filter((el) => el.offsetParent !== null);

        if (focusables.length === 0) {
          e.preventDefault();
          panelRef.current.focus();
          return;
        }

        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement as HTMLElement | null;

        if (e.shiftKey) {
          if (!active || active === first || !panelRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (!active || active === last || !panelRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      window.removeEventListener('keydown', handleKeyDown);
      if (previousFocusRef.current && typeof previousFocusRef.current.focus === 'function') {
        previousFocusRef.current.focus();
      }
    };
  }, [isOpen, disableClose, onClose]);

  return panelRef;
}

/**
 * Shared accessible slide-over drawer enforcing role="dialog", aria-modal="true",
 * Escape-key dismissal, Tab focus trapping, and focus restoration to the trigger element.
 */
export function SlideOverDrawer({
  isOpen,
  onClose,
  titleId,
  ariaLabel = 'Dialog',
  widthClass = 'max-w-2xl',
  disableClose = false,
  backdropClassName = 'bg-slate-900/60 backdrop-blur-sm',
  panelClassName = '',
  children,
}: SlideOverDrawerProps) {
  const generatedId = useId();
  const panelRef = useDialogA11y({ isOpen, onClose, disableClose });

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 overflow-hidden"
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-label={titleId ? undefined : ariaLabel}
      data-drawer-id={generatedId}
    >
      <div
        className={`fixed inset-0 transition-opacity ${backdropClassName}`}
        onClick={() => {
          if (!disableClose) onClose();
        }}
        aria-hidden="true"
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        className={`fixed inset-y-0 right-0 flex w-full ${widthClass} flex-col bg-white dark:bg-slate-900 border-l border-slate-200 dark:border-slate-800 shadow-2xl outline-none transition-transform duration-200 ${panelClassName}`}
      >
        {children}
      </div>
    </div>
  );
}
