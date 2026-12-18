/**
 * Provider model discovery (2.6.0): `providers.<id>.discovery` with a gateway
 * format and an optional model-list URL path on the same host as the base URL.
 *
 * The config shape is the authority: `format` is one of openai/openrouter/
 * litellm, and `path` starts with a single slash without whitespace or
 * backslashes. This module is pure so the validation and merge can be pinned
 * without touching the daemon or filesystem.
 */

export const DISCOVERY_FORMATS = ["openai", "openrouter", "litellm"] as const;
export type ProviderDiscoveryFormat = (typeof DISCOVERY_FORMATS)[number];

export interface ProviderDiscovery {
  format: ProviderDiscoveryFormat;
  path?: string;
}

const PATH_PATTERN = /^\/(?![/\\])[^\\\s]*$/u;

function isFormat(value: unknown): value is ProviderDiscoveryFormat {
  return typeof value === "string" && (DISCOVERY_FORMATS as readonly string[]).includes(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Non-throwing read from config or a store, dropping invalid shapes. */
export function parseProviderDiscovery(value: unknown): ProviderDiscovery | undefined {
  if (!isRecord(value) || !isFormat(value.format)) return undefined;
  const out: ProviderDiscovery = { format: value.format };
  if (typeof value.path === "string" && value.path.trim().length > 0) {
    const path = value.path.trim();
    if (!PATH_PATTERN.test(path)) return undefined;
    out.path = path;
  }
  return out;
}

/** Strict RPC input validation; returns null for an explicit clear. */
export function validateDiscoveryInput(value: unknown): ProviderDiscovery | null {
  if (value === null) return null;
  if (!isRecord(value)) {
    throw new Error("rpc: discovery must be an object or null");
  }
  if (!isFormat(value.format)) {
    throw new Error("rpc: discovery format must be openai, openrouter or litellm");
  }
  const out: ProviderDiscovery = { format: value.format };
  if (value.path !== undefined) {
    if (typeof value.path !== "string") throw new Error("rpc: discovery path must be a string");
    const path = value.path.trim();
    if (path.length > 0) {
      if (!PATH_PATTERN.test(path)) {
        throw new Error("rpc: discovery path must start with / and contain no spaces or backslashes");
      }
      out.path = path;
    }
  }
  return out;
}

function entryDiscovery(entry: unknown): ProviderDiscovery | undefined {
  if (!isRecord(entry)) return undefined;
  return parseProviderDiscovery(entry.discovery);
}

/** Effective discovery from merged config layers, V2 key first then legacy. */
export function readProviderDiscovery(
  layers: Record<string, unknown>,
  providerID: string,
): ProviderDiscovery | undefined {
  const providers = layers.providers;
  if (isRecord(providers)) {
    const found = entryDiscovery(providers[providerID]);
    if (found) return found;
  }
  const legacy = layers.provider;
  if (isRecord(legacy)) return entryDiscovery(legacy[providerID]);
  return undefined;
}
