/* Verify every [data-theme] block defines the full --oc2-* token set and keeps
   primary, muted, and secondary text readable on both main surfaces.
   Run: node scripts/check-themes.mjs */
import fs from "node:fs";

const css = fs.readFileSync("webview-src/styles.css", "utf8");

// Collect tokens defined in the :root base block
const rootBlock = /(^|\n):root \{([\s\S]*?)\n\}/.exec(css);
if (!rootBlock) {
  console.error("FAIL: no :root block found");
  process.exit(1);
}
const baseTokens = [...rootBlock[2].matchAll(/--oc2-[A-Za-z0-9-]+\s*:/g)]
  .map((m) => m[0].trim())
  // Layout, density, typography, and elevation tokens are theme-invariant:
  // defined once in :root and swapped via [data-density], never per theme.
  .filter(
    (t) =>
      !/^--oc2-(font-|line-height:|space-|radius(?:-sm|-lg)?:|control-|shadow-|mono:|chat-width:)/.test(
        t,
      ),
  );

function parseTokens(body) {
  return new Map(
    [...body.matchAll(/(--oc2-[A-Za-z0-9-]+)\s*:\s*([^;]+);/g)].map((match) => [
      match[1],
      match[2].trim(),
    ]),
  );
}

function rgb(hex) {
  const value = hex.replace("#", "");
  if (!/^[0-9a-f]{6}$/i.test(value)) return undefined;
  return [0, 2, 4].map((offset) => Number.parseInt(value.slice(offset, offset + 2), 16) / 255);
}

function luminance(hex) {
  const channels = rgb(hex);
  if (!channels) return undefined;
  const [red, green, blue] = channels.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

function contrast(foreground, background) {
  if (!foreground || !background) return undefined;
  const first = luminance(foreground);
  const second = luminance(background);
  if (first === undefined || second === undefined) return undefined;
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
}

function contrastFailures(id, tokens) {
  const backgrounds = ["--oc2-bg", "--oc2-bg-surface"];
  // Every token that is painted as text somewhere in styles.css. The `fg-*`
  // family is body copy; the rest are badges, tool labels, status pills and
  // inline errors, all of which render at 11-13px, so they are normal-size text
  // and owe 4.5:1 rather than the 3:1 a graphic owes.
  const foregrounds = [
    "--oc2-fg",
    "--oc2-fg-muted",
    "--oc2-fg-subtle",
    "--oc2-accent-text",
    "--oc2-link",
    "--oc2-error",
    "--oc2-success",
    "--oc2-warn",
    "--oc2-question",
    "--oc2-skill",
    "--oc2-tool-read",
    "--oc2-tool-edit",
    "--oc2-tool-shell",
  ];
  const failures = [];
  for (const foreground of foregrounds) {
    for (const background of backgrounds) {
      const ratio = contrast(tokens.get(foreground), tokens.get(background));
      if (ratio === undefined) {
        failures.push(`${foreground} on ${background} (missing or invalid colour)`);
      } else if (ratio < 4.5) {
        failures.push(`${foreground} on ${background} (${ratio.toFixed(2)}:1)`);
      }
    }
  }
  // The accent is a FILL as well as a graphic: a glyph sits on top of it in
  // badges and the send button, and the fill itself must be distinguishable
  // from the page it sits on.
  const onAccent = contrast(tokens.get("--oc2-onAccent"), tokens.get("--oc2-accent"));
  if (onAccent === undefined) {
    failures.push("--oc2-onAccent on --oc2-accent (missing or invalid colour)");
  } else if (onAccent < 4.5) {
    failures.push(`--oc2-onAccent on --oc2-accent (${onAccent.toFixed(2)}:1)`);
  }
  const onError = contrast(tokens.get("--oc2-onError"), tokens.get("--oc2-error"));
  if (onError === undefined) {
    failures.push("--oc2-onError on --oc2-error (missing or invalid colour)");
  } else if (onError < 4.5) {
    failures.push(`--oc2-onError on --oc2-error (${onError.toFixed(2)}:1)`);
  }
  for (const background of backgrounds) {
    const ratio = contrast(tokens.get("--oc2-accent"), tokens.get(background));
    if (ratio === undefined) {
      failures.push(`--oc2-accent as graphic on ${background} (missing or invalid colour)`);
    } else if (ratio < 3) {
      failures.push(`--oc2-accent as graphic on ${background} (${ratio.toFixed(2)}:1 < 3)`);
    }
  }
  if (failures.length > 0) {
    console.error(`FAIL ${id}: contrast ${failures.join(", ")}`);
  }
  return failures.length;
}

// A token a rule references but no base `:root` block defines silently falls
// through to whatever fallback the call site wrote - which is how `--oc2-warn`
// shipped an amber literal into all six themes while every palette still
// "defined" its full set.
const baseDefinitions = new Set(
  [...css.matchAll(/(^|\n):root \{([\s\S]*?)\n\}/g)].flatMap((block) =>
    [...block[2].matchAll(/(--oc2-[A-Za-z0-9-]+)\s*:/g)].map((match) => match[1]),
  ),
);
const undefinedRefs = [
  ...new Set([...css.matchAll(/var\(\s*(--oc2-[A-Za-z0-9-]+)/g)].map((match) => match[1])),
].filter((token) => !baseDefinitions.has(token));

// A colour outside a theme block cannot follow a theme and cannot be contrast
// checked. Only theme-neutral scrim and shadow overlays are exempt, and they are
// listed rather than inferred, so a new literal has to be looked at.
const OVERLAY_LITERALS = new Set([
  // Scrims and shadows: a shadow-darkening layer is theme-neutral by definition.
  "rgba(0, 0, 0, 0.7)",
  "rgba(0, 0, 0, 0.6)",
  "rgba(0, 0, 0, 0.45)",
  "rgba(0, 0, 0, 0.35)",
  "rgba(0, 0, 0, 0.25)",
  "rgba(0, 0, 0, 0.15)",
  "rgba(0, 0, 0, 0.12)",
  "rgba(0, 0, 0, 0.08)",
  // White that is not a theme colour: the pairing QR must stay a white square
  // for scanners in every theme, and `.att-remove` is a glyph on a 70% black
  // scrim. Both are listed here so any NEW literal has to be looked at.
  "#fff",
]);
const outsideThemes = css.replace(/(^|\n):root[^{]*\{[\s\S]*?\n\}/g, "");
const literals = [
  ...new Set(
    [...outsideThemes.matchAll(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)/gi)]
      .map((match) => match[0].toLowerCase())
      .filter((value) => !OVERLAY_LITERALS.has(value)),
  ),
];

// Parse the base dark palette and every themed override.
const blocks = [...css.matchAll(/:root\[data-theme="([a-z]+)"\] \{([\s\S]*?)\n\}/g)];
const palettes = [
  { id: "dark", body: rootBlock[2] },
  ...blocks.map(([, id, body]) => ({ id, body })),
];
let failures = 0;
if (undefinedRefs.length > 0) {
  console.error(`FAIL: undefined token reference(s): ${undefinedRefs.join(", ")}`);
  failures++;
}
if (literals.length > 0) {
  console.error(`FAIL: hardcoded colour literal(s) outside a theme block: ${literals.join(", ")}`);
  failures++;
}
for (const { id, body } of palettes) {
  const tokens = parseTokens(body);
  const defined = new Set(tokens.keys());
  const missing = baseTokens.filter((token) => !defined.has(token.replace(/\s*:$/, "")));
  if (missing.length > 0) {
    console.error(`FAIL ${id}: missing ${missing.length} token(s): ${missing.join(", ")}`);
    failures++;
  }
  const contrastCount = contrastFailures(id, tokens);
  failures += contrastCount;
  if (missing.length === 0 && contrastCount === 0) {
    console.log(`OK   ${id}: ${baseTokens.length} theme tokens, contrast and references clean`);
  }
}
console.log(`\n${palettes.length} palettes checked against ${baseTokens.length} base theme tokens`);
process.exit(failures === 0 && palettes.length >= 6 ? 0 : 1);
