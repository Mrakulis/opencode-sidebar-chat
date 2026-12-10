import { useEffect, useRef, type ReactNode } from "react";
import { Icon } from "./icons";

interface DrawerProps {
  /** Always-visible title in the header. */
  title: string;
  onClose(): void;
  /** Extra controls placed in the header, before the close button. */
  actions?: ReactNode;
  /** Optional full-width row rendered directly under the header (e.g. search). */
  toolbar?: ReactNode;
  /** Optional sticky footer. */
  footer?: ReactNode;
  /** Extra class names on the dialog element. */
  className?: string;
  children: ReactNode;
}

/**
 * Shared modal surface. Owns the backdrop, dialog semantics, Esc handling,
 * a consistent header/close button and the scrollable list body so every
 * drawer looks and behaves the same.
 */
export function Drawer({
  title,
  onClose,
  actions,
  toolbar,
  footer,
  className,
  children,
}: DrawerProps) {
  const dialogRef = useRef<HTMLElement | null>(null);

  // Esc closes this drawer. Capture-phase so it wins over page-level handlers.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  // Move focus into the dialog on open, restore it on close, lock background
  // scroll, and trap Tab within the dialog while it is open.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const dialog = dialogRef.current;
    // `data-autofocus` wins over DOM order: a search field in the toolbar would
    // otherwise lose to the header's close button, which is what made the
    // Ctrl K session switcher open un-typeable.
    const focusable =
      dialog?.querySelector<HTMLElement>("[data-autofocus]") ??
      dialog?.querySelector<HTMLElement>("input, textarea, button, select, [tabindex]");
    (focusable ?? dialog)?.focus();

    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const focusables = (): HTMLElement[] =>
      dialog
        ? Array.from(
            dialog.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          )
        : [];

    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== "Tab" || !dialog) return;
      const nodes = focusables();
      if (nodes.length === 0) return;
      const first = nodes[0];
      const last = nodes[nodes.length - 1];
      if (!first || !last) return;
      const active = document.activeElement as HTMLElement | null;
      if (e.shiftKey && (active === first || !dialog.contains(active))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);

    return () => {
      document.body.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKey, true);
      previous?.focus?.();
    };
  }, []);

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <aside
        ref={dialogRef}
        className={`drawer${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <header className="drawer-head">
          <span className="drawer-title">{title}</span>
          {actions}
          <button
            type="button"
            className="iconbtn drawer-close"
            title="Close"
            aria-label="Close"
            onClick={onClose}
          >
            <Icon name="close" />
          </button>
        </header>
        {toolbar && <div className="drawer-toolbar">{toolbar}</div>}
        <div className="drawer-list">{children}</div>
        {footer && <div className="drawer-footer">{footer}</div>}
      </aside>
    </div>
  );
}
