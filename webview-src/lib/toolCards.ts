/**
 * How a shell or edit tool card decides whether it starts open.
 *
 * Three modes per family, set in `opencode2.ui.shellToolCards` /
 * `opencode2.ui.editToolCards`:
 *
 *  - `collapsed` - always starts closed; only a click opens it, even while the
 *    command runs.
 *  - `expanded`  - starts open everywhere, history included.
 *  - `latest`    - starts open in the newest turn only, so the run you just
 *    watched stays readable while older turns stay out of the way.
 *
 * Pure and dependency-free: the card component owns the React state, this owns
 * the decision, and the decision is unit tested (see `test/toolCards.test.ts`).
 */

import { type ToolCardMode } from "../../src/protocol";

export { TOOL_CARD_MODES, isToolCardMode, type ToolCardMode } from "../../src/protocol";

/** The card families a mode can be configured for. */
export interface ToolCardSettings {
  shell: ToolCardMode;
  edit: ToolCardMode;
}

/**
 * The mode that governs one card.
 *
 * Reads, questions, subagent dispatches and neutral wrappers are not in the
 * settings at all: they stay collapsed, because announcing them is the point and
 * their bodies are rarely worth the space.
 */
export function toolCardModeFor(
  kind: "shell" | "edit" | "read" | "question" | "neutral" | "unknown",
  settings: ToolCardSettings,
): ToolCardMode {
  if (kind === "shell") return settings.shell;
  if (kind === "edit") return settings.edit;
  return "collapsed";
}

/** Whether a freshly mounted card starts open. */
export function toolCardInitialOpen(mode: ToolCardMode, isLatestTurn: boolean): boolean {
  if (mode === "collapsed") return false;
  if (mode === "expanded") return true;
  return isLatestTurn;
}

/**
 * Whether a card that is still streaming should be forced open.
 *
 * A running command is meant to be watched, but never against the user's own
 * click: `userToggled` is the caller's record that this card was opened or
 * closed by hand during the run, and it wins for the rest of that run.
 */
export function toolCardAutoOpens(
  mode: ToolCardMode,
  live: boolean,
  userToggled: boolean,
): boolean {
  if (!live || userToggled) return false;
  return mode !== "collapsed";
}
