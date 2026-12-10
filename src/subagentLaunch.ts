/**
 * `subagent.launch`: create a child session under a parent, then start it.
 *
 * Split out from `rpc.ts` (which imports `vscode`) so the failure path is
 * testable. That path is the whole point: when the prompt fails — a provider
 * error is the common case — the caller never learns the child's id, so without
 * a rollback the child session stays on the daemon forever, listed in the
 * subagents drawer with no run behind it.
 */

export interface SubagentLaunchInput {
  parentID: string;
  text: string;
  directory?: string;
  agent?: string;
  title?: string;
}

/** The daemon calls this launch needs, injected for tests. */
export interface SubagentLaunchApi {
  create(input: SubagentLaunchInput): Promise<{ id: string }>;
  prompt(sessionID: string, text: string): Promise<unknown>;
  remove(sessionID: string): Promise<unknown>;
}

/** Create the child, start it, and remove it again if starting it fails. */
export async function launchSubagent(
  api: SubagentLaunchApi,
  input: SubagentLaunchInput,
): Promise<{ id: string }> {
  const child = await api.create(input);
  try {
    await api.prompt(child.id, input.text);
  } catch (error) {
    // Best effort: a cleanup failure must never mask the real error.
    await api.remove(child.id).catch(() => undefined);
    throw error;
  }
  return child;
}
