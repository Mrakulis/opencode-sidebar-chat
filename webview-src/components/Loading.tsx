/**
 * Two loading/announcement primitives shared by every surface.
 *
 * Before this, each drawer printed its own sentence ("Loading instructions.",
 * "Loading agents.", "Loading."), which read as a flash of text in a narrow
 * panel and said nothing to a screen reader before it disappeared again. A
 * skeleton shows the shape immediately, and the label does the talking for
 * anyone who cannot see the shape.
 */

interface SkeletonRowsProps {
  /** Placeholder rows to draw. Three is enough to imply a list. */
  rows?: number;
  /** What is loading. Announced once, never rendered visually. */
  label: string;
  /** Extra class names (e.g. `skeleton-feed` to center in an empty feed). */
  className?: string;
}

export function SkeletonRows({ rows = 3, label, className }: SkeletonRowsProps) {
  return (
    <div
      className={className ? `skeleton ${className}` : "skeleton"}
      role="status"
      aria-live="polite"
      aria-busy="true"
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: rows }, (_, index) => (
        <span key={index} className="skeleton-row" aria-hidden="true" />
      ))}
    </div>
  );
}

/**
 * Polite live region for events nobody clicked: a dropped connection, a run
 * starting or finishing, a permission card arriving. Rendered once by `App`
 * and fed by `useAnnouncer`.
 */
export function LiveRegion({ message }: { message: string }) {
  return (
    <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
      {message}
    </div>
  );
}
