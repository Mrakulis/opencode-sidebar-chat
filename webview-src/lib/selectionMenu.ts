import { copyableSelection, selectionContextPayload } from "../../src/selectionText";
import { rpc } from "./rpc";

/**
 * Rendered message text: `.md` is a markdown body, `.bubble` a user message.
 * The attribute goes here rather than on the feed scroller because contexts
 * are inherited: the timeline also renders form cards with real inputs, and
 * hiding the built-in entries there would take Paste away from them.
 */
const MESSAGE_TEXT_SELECTOR = ".md, .bubble";

/** Dragging a selection fires this on every step; report the settled text. */
const REPORT_DELAY_MS = 120;

/**
 * Keep the scroller's `data-vscode-context` and the host's copy of the
 * selection in step.
 *
 * The attribute is what makes the contributed Copy item appear only while
 * something is selected (`selectionContextPayload` sets the context key), and
 * the RPC is what gives the command text to write. Both are refreshed from the
 * same read, so the item can never show for an empty selection.
 */
export function installSelectionMenu(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const sync = (): void => {
    const text = copyableSelection(document.getSelection()?.toString());
    const payload = selectionContextPayload(text);
    for (const el of document.querySelectorAll<HTMLElement>(MESSAGE_TEXT_SELECTOR)) {
      // The report settles on every drag step, so skip the DOM write when the
      // value is already what this selection would set.
      if (el.dataset.vscodeContext !== payload) el.dataset.vscodeContext = payload;
    }
    void rpc.call("ui.selection", { text: text ?? "" }).catch(() => undefined);
  };

  const onSelectionChange = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(sync, REPORT_DELAY_MS);
  };

  document.addEventListener("selectionchange", onSelectionChange);
  return () => {
    if (timer !== undefined) clearTimeout(timer);
    document.removeEventListener("selectionchange", onSelectionChange);
  };
}
