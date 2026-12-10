import type { ReactNode } from "react";

/** Normalised row shared by every composer picker (`/` commands, `@` files). */
export interface PopoverItem {
  key: string;
  /** Badge text (e.g. `cmd`, `skill`, `gui`, `@`). */
  badge: string;
  /** Badge modifier class(es), e.g. `command gui` or `file`. */
  badgeClass: string;
  name: string;
  desc?: string;
  title: string;
}

interface Props {
  ariaLabel: string;
  /** Left side of the header row (may include filter chips). */
  head: ReactNode;
  items: PopoverItem[];
  index: number;
  onHover(i: number): void;
  onPick(i: number): void;
  /** Rendered inside `.oc2-popover-empty` when `items` is empty. */
  empty: ReactNode;
  hint: string;
  preview?: ReactNode;
}

/**
 * One composer autocomplete popover, shared by the `/` (commands & skills) and
 * `@` (file mentions) triggers so their shell, list rows, empty state and hint
 * line can never drift apart. Keyboard navigation lives in the composer.
 */
export function ComposerPopover({
  ariaLabel,
  head,
  items,
  index,
  onHover,
  onPick,
  empty,
  hint,
  preview,
}: Props) {
  return (
    <div className="oc2-popover" role="listbox" aria-label={ariaLabel}>
      <div className="oc2-popover-head">{head}</div>
      {items.length === 0 ? (
        <div className="oc2-popover-empty">{empty}</div>
      ) : (
        items.map((it, i) => (
          <button
            key={it.key}
            type="button"
            role="option"
            aria-selected={i === index}
            className={`oc2-pop-item${i === index ? " sel" : ""}`}
            onMouseEnter={() => onHover(i)}
            onClick={() => onPick(i)}
            title={it.title}
          >
            <span className={`oc2-pop-badge ${it.badgeClass}`}>{it.badge}</span>
            <span className="oc2-pop-name">{it.name}</span>
            {it.desc && <span className="oc2-pop-desc">{it.desc}</span>}
          </button>
        ))
      )}
      {preview}
      <div className="oc2-popover-hint">{hint}</div>
    </div>
  );
}
