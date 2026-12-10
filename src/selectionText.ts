/**
 * The transcript's own Copy entry, and the text it writes.
 *
 * Upstream, the Copy item VS Code adds to a webview context menu runs the
 * workbench's copy command against the workbench document, which holds no
 * selection, so it writes nothing and the clipboard keeps whatever it held
 * before (microsoft/vscode#177043; reported for VSCodium on Linux, where the
 * keyboard route still works because the webview handles that one itself).
 *
 * A webview cannot repair that command: the click happens in the workbench
 * document, outside our frame. It can replace it instead. The transcript
 * scroller carries `preventDefaultContextMenuItems`, which drops the entries
 * VS Code would have added there, and `webview/context` contributes a Copy of
 * our own whose command writes through `vscode.env.clipboard`, the host route
 * the message chip and the code-block button already use.
 *
 * These helpers are shared by both halves of that so they cannot disagree
 * about whether there is anything to copy. The webview decides it while
 * building the context payload; the command decides it again before writing,
 * because the selection can change between opening the menu and clicking.
 */

/** Context key the webview publishes on the scroller, read by the `when` clause. */
export const SELECTION_CONTEXT_KEY = "oc2Selection";

/**
 * The text a menu Copy should put on the clipboard, or `undefined` when the
 * selection is empty or whitespace only.
 *
 * Trailing whitespace and the CRLF of a Windows selection are dropped; leading
 * whitespace and the indentation inside the selection are preserved, because a
 * copied code block that lost its indentation is worse than no copy at all.
 */
export function copyableSelection(text: string | undefined | null): string | undefined {
  if (typeof text !== "string") return undefined;
  const normalized = text.replace(/\r\n/g, "\n").replace(/[ \t\n]+$/, "");
  return normalized.trim() ? normalized : undefined;
}

/**
 * The `data-vscode-context` value for a message body.
 *
 * `preventDefaultContextMenuItems` is what removes the broken Copy (and the
 * Paste that has nothing to paste into) from message text only. It must not go
 * on the scroller above it: timeline cards contain real form fields, and the
 * context is inherited by descendants, so hiding Paste there would take it
 * away from the inputs that need it.
 */
export function selectionContextPayload(text: string | undefined | null): string {
  return JSON.stringify({
    webviewSection: "message",
    preventDefaultContextMenuItems: true,
    [SELECTION_CONTEXT_KEY]: copyableSelection(text) ? "yes" : "no",
  });
}
