/**
 * Validation for automations: creating one (2.3.1 `POST
 * /api/experimental/automation`) and the 2.6.0 in-place edit (`PATCH
 * /api/experimental/automation/{id}`).
 *
 * The panel edits the safe fields (name, timeout, trigger, action, expiry and
 * state) and creates automations through the same vocabulary the daemon's own
 * `/automation` command uses. Every field is validated here because the wire is
 * a trust boundary; timeout is cleared with `false`, matching the update
 * contract, and only code/shell actions accept one.
 */

export type AutomationTrigger =
  | { type: "at"; at: string; tz?: string }
  | { type: "every"; every: string; tz?: string }
  | { type: "cron"; cron: string; tz?: string }
  | {
      type: "event";
      server: string;
      event: string;
      args?: unknown;
    };

export type AutomationAction =
  | {
      type: "prompt";
      prompt: string;
      to?: { session: string } | { subagent: string; model?: string };
    }
  | { type: "code"; code: string; args?: unknown }
  | { type: "shell"; command: string };

export interface AutomationCreate {
  name: string;
  trigger: AutomationTrigger;
  action: AutomationAction;
  sessionID?: string;
  directory?: string;
  expires?: string;
  timeout?: string;
  state?: unknown;
}

export interface AutomationUpdatePatch {
  name?: string;
  timeout?: string | false;
  trigger?: AutomationTrigger;
  action?: AutomationAction;
  expires?: string | false;
  state?: unknown;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`rpc: automation '${field}' must be a non-empty string`);
  }
  return value.trim();
}

function optionalString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requiredString(value, field);
}

/** A JSON-serialisable value for `args`/`state`; rejects undefined/functions. */
function jsonValue(value: unknown, field: string): unknown {
  try {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new Error("undefined");
    return JSON.parse(encoded) as unknown;
  } catch {
    throw new Error(`rpc: automation '${field}' must be JSON-serializable`);
  }
}

export function buildAutomationTrigger(raw: unknown): AutomationTrigger {
  if (!isRecord(raw)) throw new Error("rpc: automation 'trigger' must be an object");
  const type = raw.type;
  const tz = optionalString(raw.tz, "trigger.tz");
  if (type === "at" || type === "every" || type === "cron") {
    const field = type;
    const value = requiredString(raw[field], `trigger.${field}`);
    return { type, [field]: value, ...(tz ? { tz } : {}) } as AutomationTrigger;
  }
  if (type === "event") {
    const server = requiredString(raw.server, "trigger.server");
    const event = requiredString(raw.event, "trigger.event");
    const args = raw.args === undefined ? undefined : jsonValue(raw.args, "trigger.args");
    return {
      type,
      server,
      event,
      ...(args !== undefined ? { args } : {}),
    };
  }
  throw new Error("rpc: automation 'trigger.type' must be at, every, cron or event");
}

export function buildAutomationAction(raw: unknown): AutomationAction {
  if (!isRecord(raw)) throw new Error("rpc: automation 'action' must be an object");
  const type = raw.type;
  if (type === "prompt") {
    const prompt = requiredString(raw.prompt, "action.prompt");
    const action: AutomationAction = { type, prompt };
    if (raw.to !== undefined) {
      if (!isRecord(raw.to)) throw new Error("rpc: automation 'action.to' must be an object");
      const session = raw.to.session;
      const subagent = raw.to.subagent;
      if (session !== undefined && subagent !== undefined) {
        throw new Error("rpc: automation 'action.to' cannot name both a session and a subagent");
      }
      if (session !== undefined) {
        action.to = { session: requiredString(session, "action.to.session") };
      } else if (subagent !== undefined) {
        const model = optionalString(raw.to.model, "action.to.model");
        action.to = {
          subagent: requiredString(subagent, "action.to.subagent"),
          ...(model ? { model } : {}),
        };
      } else {
        throw new Error("rpc: automation 'action.to' needs a session or a subagent");
      }
    }
    return action;
  }
  if (type === "code") {
    const code = requiredString(raw.code, "action.code");
    const args = raw.args === undefined ? undefined : jsonValue(raw.args, "action.args");
    return { type, code, ...(args !== undefined ? { args } : {}) };
  }
  if (type === "shell") {
    return { type, command: requiredString(raw.command, "action.command") };
  }
  throw new Error("rpc: automation 'action.type' must be prompt, code or shell");
}

function requiresTimeout(action: AutomationAction | undefined): boolean {
  return action === undefined || action.type === "code" || action.type === "shell";
}

/** Map a failed automation write response to the message the panel shows. */
function automationWriteFailure(
  status: number,
  bodyText: string,
  unsupportedMessage: string,
  fallback: string,
): AutomationUpdateFailure {
  let message: string | undefined;
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown };
    if (typeof parsed.message === "string" && parsed.message.trim())
      message = parsed.message.trim();
  } catch {
    const plain = bodyText.trim();
    if (plain && !/^404 page not found$/i.test(plain)) message = plain.slice(0, 300);
  }
  if (status === 404 || status === 405) {
    if (message) return { ok: false, message };
    return { ok: false, unsupported: true, message: unsupportedMessage };
  }
  return { ok: false, message: message ?? `${fallback} (HTTP ${status}).` };
}

/** Map a failed PATCH response to the message the panel shows. */
export function automationUpdateFailure(status: number, bodyText: string): AutomationUpdateFailure {
  return automationWriteFailure(
    status,
    bodyText,
    "Editing automations needs OpenCode 2.6.0 or newer.",
    "The daemon refused that change",
  );
}

/** Map a failed POST response to the message the panel shows. */
export function automationCreateFailure(status: number, bodyText: string): AutomationUpdateFailure {
  return automationWriteFailure(
    status,
    bodyText,
    "Creating automations needs OpenCode 2.3.1 or newer.",
    "The daemon refused that automation",
  );
}

export function buildAutomationCreate(params: unknown): AutomationCreate {
  if (!isRecord(params)) {
    throw new Error("rpc: automation create requires an object");
  }
  const name = requiredString(params.name, "name");
  const trigger = buildAutomationTrigger(params.trigger);
  const action = buildAutomationAction(params.action);
  const sessionID = optionalString(params.sessionID, "sessionID");
  const directory = optionalString(params.directory, "directory");
  const expires = optionalString(params.expires, "expires");
  const timeout = optionalString(params.timeout, "timeout");
  if (timeout !== undefined && !requiresTimeout(action)) {
    throw new Error("rpc: automation 'timeout' is only allowed for code and shell actions");
  }
  const state = params.state === undefined ? undefined : jsonValue(params.state, "state");
  return {
    name,
    trigger,
    action,
    ...(sessionID ? { sessionID } : {}),
    ...(directory ? { directory } : {}),
    ...(expires ? { expires } : {}),
    ...(timeout ? { timeout } : {}),
    ...(state !== undefined ? { state } : {}),
  };
}

export function buildAutomationUpdate(params: unknown): AutomationUpdate {
  if (!isRecord(params)) {
    throw new Error("rpc: automation update requires an object");
  }
  const id = requiredString(params.id, "id");
  const patch: AutomationUpdatePatch = {};
  if (params.name !== undefined) patch.name = requiredString(params.name, "name");
  if (params.trigger !== undefined) patch.trigger = buildAutomationTrigger(params.trigger);
  if (params.action !== undefined) patch.action = buildAutomationAction(params.action);
  if (params.timeout !== undefined) {
    if (params.timeout !== false) {
      if (typeof params.timeout !== "string" || params.timeout.trim().length === 0) {
        throw new Error("rpc: automation 'timeout' must be a duration string or false");
      }
      if (params.action !== undefined && !requiresTimeout(patch.action)) {
        throw new Error("rpc: automation 'timeout' is only allowed for code and shell actions");
      }
      patch.timeout = params.timeout.trim();
    } else {
      patch.timeout = false;
    }
  }
  if (params.expires !== undefined) {
    if (params.expires === false) patch.expires = false;
    else patch.expires = requiredString(params.expires, "expires");
  }
  if (params.state !== undefined) patch.state = jsonValue(params.state, "state");
  if (Object.keys(patch).length === 0) {
    throw new Error(
      "rpc: automation update needs at least one of name, timeout, trigger, action, expires or state",
    );
  }
  return { id, patch };
}
