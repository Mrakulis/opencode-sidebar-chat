/**
 * Composer draft merging.
 *
 * Pure (no DOM, no RPC) so plain node tests can load it. Every path that stages
 * text into the composer shares this rule: a message "edit" action, a builtin
 * prefill (`/web `), and the host's "Ask About Selection". A staged prompt must
 * never discard what the user has already typed, so this appends rather than
 * replaces, and it collapses the join so a draft of pure whitespace does not
 * leave a gap above the staged text.
 */
export function mergeDraft(existing: string, incoming: string): string {
  if (!incoming) return existing;
  if (!existing.trim()) return incoming;
  return `${existing.replace(/\s+$/, "")}\n\n${incoming.replace(/^\s+/, "")}`;
}
