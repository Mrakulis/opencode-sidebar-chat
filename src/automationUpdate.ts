/**
 * Validation for the 2.6.0 in-place automation edit (`PATCH
 * /api/experimental/automation/{id}`).
 *
 * The panel edits only the safe metadata fields: a display name and the
 * optional timeout for code/shell actions. Trigger and action authoring stay
 * with `/automation`; timeout is cleared with `false`, matching the upstream
 * update contract.
 */

export interface AutomationUpdatePatch {
  name?: string;
  timeout?: string | false;
}

export interface AutomationUpdate {
  id: string;
  patch: AutomationUpdatePatch;
}

export interface AutomationUpdateFailure {
  ok: false;
  unsupported?: true;
  message: string;
}

/** Map a failed PATCH response to the message the panel shows. */
export function automationUpdateFailure(status: number, bodyText: string): AutomationUpdateFailure {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim()) message = parsed.message.trim();
  } catch {
    const plain = bodyText.trim();
    if (plain && !/^404 page not found$/i.test(plain)) message = plain.slice(0, 300);
  }
  if (status === 404 || status === 405) {
    if (message) return { ok: false, message };
    return {
      ok: false,
      unsupported: true,
      message: "Editing automations needs OpenCode 2.6.0 or newer.",
    };
  }
  return { ok: false, message: message ?? `The daemon refused that change (HTTP ${status}).` };
}

export function buildAutomationUpdate(params: unknown): AutomationUpdate {
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    throw new Error("rpc: automation update requires an object");
  }
  const p = params as Record<string, unknown>;
  const id = typeof p.id === "string" ? p.id.trim() : "";
  if (!id) throw new Error("rpc: automation update requires a non-empty 'id'");
  const patch: AutomationUpdatePatch = {};
  if (p.name !== undefined) {
    if (typeof p.name !== "string" || p.name.trim().length === 0) {
      throw new Error("rpc: automation 'name' must be a non-empty string");
    }
    patch.name = p.name.trim();
  }
  if (p.timeout !== undefined) {
    if (p.timeout !== false) {
      if (typeof p.timeout !== "string" || p.timeout.trim().length === 0) {
        throw new Error("rpc: automation 'timeout' must be a duration string or false");
      }
      patch.timeout = p.timeout.trim();
    } else {
      patch.timeout = false;
    }
  }
  if (Object.keys(patch).length === 0) {
    throw new Error("rpc: automation update needs 'name' or 'timeout'");
  }
  return { id, patch };
}
