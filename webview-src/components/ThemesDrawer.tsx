import type { ChatWidth, ShowReasoning, TextDirection } from "../../src/protocol";
import { THEMES } from "../lib/themeCatalog";
import { Drawer } from "./Drawer";

const REASONING_CHOICES: ReadonlyArray<{ value: ShowReasoning; label: string; hint: string }> = [
  { value: "hide", label: "Hidden", hint: "Do not render reasoning at all" },
  { value: "collapsed", label: "Collapsed", hint: "Show a one-line summary per turn" },
  { value: "expanded", label: "Expanded", hint: "Show reasoning in full" },
];

const WIDTH_CHOICES: ReadonlyArray<{ value: ChatWidth; label: string; hint: string }> = [
  { value: "comfortable", label: "Comfortable", hint: "A book-like reading measure (~780px)" },
  { value: "wide", label: "Wide", hint: "Fills a laptop window (~1100px)" },
  { value: "full", label: "Full", hint: "Uses the whole width of an editor tab" },
];

const DIRECTION_CHOICES: ReadonlyArray<{ value: TextDirection; label: string; hint: string }> = [
  {
    value: "auto",
    label: "Auto",
    hint: "Each paragraph follows its first strong character; code stays left-to-right",
  },
  { value: "rtl", label: "Right to left", hint: "Always right-to-left, whatever a message opens with" },
  { value: "ltr", label: "Left to right", hint: "Always left-to-right, the behaviour before this setting" },
];

/**
 * The theme list and the other appearance choices that used to be slash
 * commands.
 *
 * All of them live in `ui.*` and all are the sidebar's own: VS Code's theme
 * does not drive them, which is why picking a palette here is the only way to
 * change it. Choosing applies immediately, because each row is a real
 * preference rather than a preview.
 */
export function ThemesDrawer({
  theme,
  reasoning,
  chatWidth,
  textDirection,
  onSelectTheme,
  onSelectReasoning,
  onSelectChatWidth,
  onSelectTextDirection,
  onClose,
}: {
  theme: string;
  reasoning: ShowReasoning;
  chatWidth: ChatWidth;
  textDirection: TextDirection;
  onSelectTheme(id: string): void;
  onSelectReasoning(value: ShowReasoning): void;
  onSelectChatWidth(value: ChatWidth): void;
  onSelectTextDirection(value: TextDirection): void;
  onClose(): void;
}) {
  return (
    <Drawer
      title="Themes"
      onClose={onClose}
      footer={
        <div className="drawer-legend">
          <span className="legend-item">Sidebar palette, independent of the VS Code theme</span>
        </div>
      }
    >
      <div className="themes-section">palette</div>
      <div className="themes-list" role="radiogroup" aria-label="Sidebar theme">
        {THEMES.map((t) => (
          <button
            key={t.id}
            type="button"
            className="theme-row"
            role="radio"
            aria-checked={t.id === theme}
            data-active={t.id === theme}
            onClick={() => onSelectTheme(t.id)}
          >
            <span
              className="theme-swatch"
              data-active={t.id === theme}
              style={{ background: t.swatch }}
              aria-hidden
            />
            <span className="theme-row-label">{t.label}</span>
            {t.id === theme && <span className="theme-row-check">current</span>}
          </button>
        ))}
      </div>

      <div className="themes-section">reasoning</div>
      <div className="reasoning-row" role="radiogroup" aria-label="Reasoning visibility">
        {REASONING_CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            className="reasoning-choice"
            role="radio"
            aria-checked={c.value === reasoning}
            data-active={c.value === reasoning}
            title={c.hint}
            onClick={() => onSelectReasoning(c.value)}
          >
            {c.label}
          </button>
        ))}
      </div>

      {/* Only a wide editor tab can show the difference; a sidebar is narrower
          than every choice, so the label says so instead of leaving the row
          looking inert. */}
      <div className="themes-section">chat width</div>
      <div className="reasoning-row" role="radiogroup" aria-label="Chat column width">
        {WIDTH_CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            className="reasoning-choice"
            role="radio"
            aria-checked={c.value === chatWidth}
            data-active={c.value === chatWidth}
            title={`${c.hint}. Only visible in a wide editor tab.`}
            onClick={() => onSelectChatWidth(c.value)}
          >
            {c.label}
          </button>
        ))}
      </div>

      <div className="themes-section">text direction</div>
      <div className="reasoning-row" role="radiogroup" aria-label="Message text direction">
        {DIRECTION_CHOICES.map((c) => (
          <button
            key={c.value}
            type="button"
            className="reasoning-choice"
            role="radio"
            aria-checked={c.value === textDirection}
            data-active={c.value === textDirection}
            title={c.hint}
            onClick={() => onSelectTextDirection(c.value)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </Drawer>
  );
}
