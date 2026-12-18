/**
 * Pure helpers for the provider/model SETTINGS editor.
 *
 * The published V2 client has no write route for provider settings
 * (`ConfigUpdateInput` carries only `shell`), so the only way to save
 * `providers.<id>.settings` is to edit the user's own config file. This module
 * owns the merge and the serialization and nothing else; the filesystem and
 * `location.reload` IO lives in `rpc.ts`.
 *
 * Two deliberate choices, both so a commented config is never reformatted:
 *
 * 1. Reading tolerates JSONC (comments and trailing commas), because the file
 *    the daemon loads may well be `opencode.jsonc`.
 * 2. Writing targets a `.json` path. `settingsWritePath` maps a `.jsonc`
 *    document to its `.json` sibling, and the daemon loads both files, so the
 *    sibling is picked up without touching the commented original.
 *
 * The settings vocabulary is the generated client's: milliseconds or `false`
 * for the three timeouts, `{ type: "summary" | "native" }` for compaction,
 * `"http" | "websocket"` for transport, `"zstd" | "gzip" | "none"` for
 * encoding. `null` clears a key, `undefined` leaves it alone.
 */

import type { ProviderDiscovery } from "./providerDiscovery";

export type CompactionKind = "summary" | "native";
export type TransportKind = "http" | "websocket";
export type EncodingKind = "zstd" | "gzip" | "none";

export interface ProviderSettingsPatch {
  /** Whole-request bound in milliseconds, or `false` to disable. */
  timeout?: number | false | null;
  /** Response-header wait in milliseconds, or `false` to disable. */
  headerTimeout?: number | false | null;
  /** Gap between streamed chunks in milliseconds, or `false` to disable. */
  chunkTimeout?: number | false | null;
  compaction?: CompactionKind | null;
  transport?: TransportKind | null;
  encoding?: EncodingKind | null;
  /**
   * Prompt-cache lifetime (2.2.0), e.g. `"5m"`. Merged into any existing
   * `cache` object; `null` clears one field, and clearing the whole key is
   * `cache: null`.
   */
  cache?: { ttl?: string | null } | null;
  /**
   * Prompt-cache warming (2.2.6): `true`/`false`, or `{ interval, duration }`
   * where `interval` may be `"auto"` (timed from the model's cache TTL).
   */
  warming?: boolean | { interval?: string | null; duration?: string | null } | null;
}

export interface ModelSettingsPatch {
  compaction?: CompactionKind | null;
  encoding?: EncodingKind | null;
}

/** Strip line and block comments while respecting string literals. */
export function stripJsonComments(text: string): string {
  let out = "";
  let inString = false;
  let inLine = false;
  let inBlock = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (inLine) {
      if (c === "\n") {
        inLine = false;
        out += c;
      }
      continue;
    }
    if (inBlock) {
      if (c === "*" && next === "/") {
        inBlock = false;
        i++;
      }
      continue;
    }
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === "/" && next === "/") {
      inLine = true;
      i++;
      continue;
    }
    if (c === "/" && next === "*") {
      inBlock = true;
      i++;
      continue;
    }
    out += c;
  }
  return out;
}

/** Drop commas that sit directly before a closing brace or bracket. */
export function stripTrailingCommas(text: string): string {
  let out = "";
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i++;
      } else if (c === '"') {
        inString = false;
      }
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j] ?? "")) j++;
      if (text[j] === "}" || text[j] === "]") continue;
    }
    out += c;
  }
  return out;
}

/**
 * Parse a config document. Returns `undefined` when the text is empty or not
 * an object, so a caller can fall back to an empty config rather than throwing
 * on a file it is about to overwrite.
 */
export function parseConfigText(text: string): Record<string, unknown> | undefined {
  const trimmed = stripTrailingCommas(stripJsonComments(text.replace(/^\uFEFF/, ""))).trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/** Pretty-print a config document the way the daemon's own examples read. */
export function serializeConfig(config: Record<string, unknown>): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * The path the settings editor writes to. A `.jsonc` document is left alone:
 * the sibling `.json` is written instead, and the daemon loads both, so a
 * commented file is never reformatted by the extension.
 */
export function settingsWritePath(pickedPath: string): string {
  return /\.jsonc$/i.test(pickedPath) ? pickedPath.replace(/\.jsonc$/i, ".json") : pickedPath;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function applyPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) {
      delete target[key];
      continue;
    }
    if (key === "compaction" && typeof value === "string") {
      target[key] = { type: value };
      continue;
    }
    // Nested settings merge instead of replacing: another tool (or a hand edit)
    // may have written a sibling key this patch knows nothing about, and a
    // whole-object set would silently drop it. A `null` field inside the patch
    // removes just that field.
    const nested = asRecord(value);
    if (nested && (key === "cache" || key === "warming")) {
      const merged = { ...ensureRecord(target, key) };
      for (const [innerKey, innerValue] of Object.entries(nested)) {
        if (innerValue === null || innerValue === undefined) delete merged[innerKey];
        else merged[innerKey] = innerValue;
      }
      if (Object.keys(merged).length === 0) delete target[key];
      else target[key] = merged;
      continue;
    }
    target[key] = value;
  }
}

function ensureRecord(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const existing = asRecord(parent[key]);
  if (existing) return existing;
  const created: Record<string, unknown> = {};
  parent[key] = created;
  return created;
}

/**
 * Merge provider-level and per-model settings into a config object and return
 * the new object. Every other key of the user's config is carried through
 * untouched.
 *
 * WHICH SHAPE IS WRITTEN MATTERS, and this is measured against a live daemon
 * rather than assumed:
 *
 * - A V2 `providers.<id>` entry takes its typed controls under `settings`.
 * - A legacy V1 `provider.<id>` entry takes the SAME controls under `options`
 *   (the daemon maps `options` into `settings` on read).
 * - When both keys define the same id, `providers` wins WHOLESALE, so writing a
 *   bare `providers.<id>` next to a legacy entry would silently drop that
 *   entry's name, package and endpoint. The legacy entry is therefore extended
 *   in place when it is the one in use.
 */
export function mergeProviderSettings(
  config: Record<string, unknown>,
  providerID: string,
  provider: ProviderSettingsPatch,
  models: Record<string, ModelSettingsPatch>,
  discovery?: ProviderDiscovery | null,
): Record<string, unknown> {
  const next = { ...config };
  const legacyMap = asRecord(next.provider);
  const v2Map = asRecord(next.providers);
  const legacyEntry = asRecord(legacyMap?.[providerID]);
  const v2Entry = asRecord(v2Map?.[providerID]);
  const useLegacy = !v2Entry && legacyEntry !== undefined;
  const rootKey = useLegacy ? "provider" : "providers";
  const settingsKey = useLegacy ? "options" : "settings";

  const root = { ...ensureRecord(next, rootKey) };
  next[rootKey] = root;
  const entry = { ...ensureRecord(root, providerID) };
  root[providerID] = entry;

  if (Object.keys(provider).length > 0) {
    const settings = { ...ensureRecord(entry, settingsKey) };
    applyPatch(settings, provider as Record<string, unknown>);
    if (Object.keys(settings).length === 0) delete entry[settingsKey];
    else entry[settingsKey] = settings;
  }

  if (discovery !== undefined) {
    if (discovery === null) delete entry.discovery;
    else entry.discovery = { ...discovery };
  }

  const modelKeys = Object.keys(models);
  if (modelKeys.length > 0) {
    const modelMap = { ...ensureRecord(entry, "models") };
    entry.models = modelMap;
    for (const modelID of modelKeys) {
      const patch = models[modelID] ?? {};
      if (Object.keys(patch).length === 0) continue;
      const modelEntry = { ...ensureRecord(modelMap, modelID) };
      modelMap[modelID] = modelEntry;
      const settings = { ...ensureRecord(modelEntry, settingsKey) };
      applyPatch(settings, patch as Record<string, unknown>);
      if (Object.keys(settings).length === 0) delete modelEntry[settingsKey];
      else modelEntry[settingsKey] = settings;
    }
  }
  return next;
}

/** Top-level daemon compaction settings (2.2.5 buffer, 2.3.1 background). */
export interface TopLevelCompactionPatch {
  /**
   * Token reserve before compaction triggers: a token count, or a
   * percentage of the model's window (`"20%"`) so one value fits models
   * with different windows. `null` clears it back to the daemon default.
   */
  buffer?: string | number | null;
  /**
   * Whether summaries run in the background (on by default since 2.3.1;
   * `false` opts out). `null` clears it back to the default.
   */
  background?: boolean | null;
}

/**
 * Merge top-level `compaction` settings into a config object and return the
 * new object. Sibling keys (inside `compaction` and at the top level) are
 * carried through untouched; clearing the last field removes the
 * `compaction` object rather than leaving an empty one for the daemon to
 * interpret. The input is not mutated.
 */
export function mergeTopLevelCompaction(
  config: Record<string, unknown>,
  patch: TopLevelCompactionPatch,
): Record<string, unknown> {
  const next = { ...config };
  const existing = asRecord(next.compaction);
  const merged: Record<string, unknown> = { ...(existing ?? {}) };
  let touched = false;
  for (const key of ["buffer", "background"] as const) {
    const value = patch[key];
    if (value === undefined) continue;
    touched = true;
    if (value === null) delete merged[key];
    else merged[key] = value;
  }
  if (!touched) return next;
  if (Object.keys(merged).length === 0) delete next.compaction;
  else next.compaction = merged;
  return next;
}

/**
 * The config key of a model, which is the OpenCode model ID with the provider
 * prefix removed (`openrouter/anthropic/claude-sonnet-4` -> `anthropic/claude-sonnet-4`).
 */
export function configModelKey(providerID: string, modelID: string): string {
  const prefix = `${providerID}/`;
  return modelID.startsWith(prefix) ? modelID.slice(prefix.length) : modelID;
}
