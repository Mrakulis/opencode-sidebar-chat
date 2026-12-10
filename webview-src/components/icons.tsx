import type { ReactNode } from "react";

/**
 * Shared line-icon set. Every icon uses the same convention as the composer's
 * original inline SVGs: 16×16 grid, `currentColor` stroke, no fill, rounded
 * caps, `aria-hidden`. This replaces the Mixed bag of Unicode glyphs / emoji
 * that used to be scattered through the header and drawers.
 */
export type IconName =
  | "mic"
  | "menu"
  | "gear"
  | "overflow"
  | "pencil"
  | "branch"
  | "mobile"
  | "mobileDevices"
  | "close"
  | "trash"
  | "plus"
  | "send"
  | "diff"
  | "folder"
  | "inbox"
  | "usage"
  | "star"
  | "check"
  | "eye"
  | "eyeOff"
  | "refresh"
  | "paperclip"
  | "cpu";

const NODES: Record<IconName, ReactNode> = {
  mic: (
    <>
      <rect x="6" y="1.6" width="4" height="7.2" rx="2" />
      <path d="M3.6 7.2a4.4 4.4 0 0 0 8.8 0" />
      <path d="M8 11.6v2.4M5.6 14h4.8" />
    </>
  ),
  menu: (
    <>
      <path d="M2.5 4h11" />
      <path d="M2.5 8h11" />
      <path d="M2.5 12h11" />
    </>
  ),
  gear: (
    <>
      <circle cx="8" cy="8" r="2.3" />
      <path d="M8 1.6v1.9M8 12.5v1.9M1.6 8h1.9M12.5 8h1.9M3.5 3.5l1.35 1.35M11.15 11.15l1.35 1.35M12.5 3.5l-1.35 1.35M4.85 11.15 3.5 12.5" />
    </>
  ),
  overflow: (
    <>
      <circle cx="3.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="8" cy="8" r="1.1" fill="currentColor" stroke="none" />
      <circle cx="12.5" cy="8" r="1.1" fill="currentColor" stroke="none" />
    </>
  ),
  pencil: (
    <>
      <path d="M11.2 2.3 13.7 4.8 5.6 12.9 2.7 13.3 3.1 10.4z" />
      <path d="M9.6 3.9 12.1 6.4" />
    </>
  ),
  branch: (
    <>
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="4.5" r="1.5" />
      <path d="M4.5 5v6" />
      <path d="M4.5 8.5h3.5a2 2 0 0 0 2-2v0" />
    </>
  ),
  mobile: (
    <>
      <rect x="4.5" y="1.5" width="7" height="13" rx="1.6" />
      <path d="M7 12.4h2" />
    </>
  ),
  /** Phone + tablet side by side: the companion runs on both form factors. */
  mobileDevices: (
    <>
      <rect x="1.8" y="4" width="5" height="9" rx="1.2" />
      <path d="M3.4 11.2h1.8" />
      <rect x="8.2" y="2" width="6" height="12" rx="1.4" />
      <path d="M10.3 12.2h1.8" />
    </>
  ),
  close: (
    <>
      <path d="M4 4l8 8" />
      <path d="M12 4l-8 8" />
    </>
  ),
  plus: (
    <>
      <path d="M8 3v10" />
      <path d="M3 8h10" />
    </>
  ),
  send: (
    <>
      <path d="M8 12V4" />
      <path d="M5 7l3-3 3 3" />
    </>
  ),
  diff: (
    <>
      <path d="M4 3v6" />
      <path d="M1 6h6" />
      <path d="M9.5 11.5h5.5" />
    </>
  ),
  folder: (
    <>
      <path d="M2 4.4A1.4 1.4 0 0 1 3.4 3h2.3l1.3 1.6h5.6A1.4 1.4 0 0 1 14 6v5.6A1.4 1.4 0 0 1 12.6 13H3.4A1.4 1.4 0 0 1 2 11.6z" />
    </>
  ),
  inbox: (
    <>
      <path d="M2 9.2 4 4h8l2 5.2V12H2z" />
      <path d="M2 9.4h3l1 1.8h4l1-1.8h3" />
    </>
  ),
  usage: (
    <>
      <path d="M3 13V9" />
      <path d="M8 13V3.5" />
      <path d="M13 13v-5" />
    </>
  ),
  star: (
    <>
      <path d="M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4L8 11.3 4.4 13.2l.7-4L2.2 6.4l4-.6z" />
    </>
  ),
  check: (
    <>
      <path d="M3 8.5 6.3 12 13 4" />
    </>
  ),
  /* Destroy, not hide: `close` (an X) means dismiss elsewhere in the UI. */
  trash: (
    <>
      <path d="M2.8 4.6h10.4" />
      <path d="M6.2 2.4h3.6" />
      <path d="M4.4 4.6 5 13a.9.9 0 0 0 .9.8h4.2a.9.9 0 0 0 .9-.8l.6-8.4" />
      <path d="M6.6 7.2v4M9.4 7.2v4" />
    </>
  ),
  eye: (
    <>
      <path d="M1.5 8S4 3.8 8 3.8 14.5 8 14.5 8 12 12.2 8 12.2 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="1.9" />
    </>
  ),
  eyeOff: (
    <>
      <path d="M2 2l12 12" />
      <path d="M6.1 4.2A6.6 6.6 0 0 1 8 3.9c4 0 6.5 4.1 6.5 4.1a12 12 0 0 1-2.4 3" />
      <path d="M9.9 11.8a6.6 6.6 0 0 1-1.9.3C4 12.1 1.5 8 1.5 8a12 12 0 0 1 2.6-3.2" />
    </>
  ),
  refresh: (
    <>
      <path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7" />
      <path d="M13.4 2.6v3.1h-3.1" />
    </>
  ),
  paperclip: (
    <>
      <path d="M10.6 4.7 5.9 9.4a1.9 1.9 0 0 0 2.7 2.7l4.6-4.6a3.3 3.3 0 0 0-4.7-4.7L3.6 7.6a4.8 4.8 0 0 0 6.8 6.8l4.1-4.1" />
    </>
  ),
  cpu: (
    <>
      <rect x="4.5" y="4.5" width="7" height="7" rx="1.1" />
      <path d="M6.5 1.8v2.7M9.5 1.8v2.7M6.5 11.5v2.7M9.5 11.5v2.7M1.8 6.5h2.7M1.8 9.5h2.7M11.5 6.5h2.7M11.5 9.5h2.7" />
    </>
  ),
};

interface IconProps {
  name: IconName;
  size?: number;
  strokeWidth?: number;
  className?: string;
}

export function Icon({ name, size = 14, strokeWidth = 2, className }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
      style={{ display: "block", flex: "none" }}
    >
      {NODES[name]}
    </svg>
  );
}
