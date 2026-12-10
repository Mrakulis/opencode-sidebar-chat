/**
 * Keep a form tied to the transcript position where it first appeared.
 * The first message wins: later messages can be appended while form.reply is
 * still in flight, and those messages must not move the answered card.
 *
 * An answered card is placed by message id, so an anchor that is not in the
 * transcript by the time you answer degrades to the trailing stack, which
 * renders at the very bottom of the feed. Two things used to produce such a
 * dead id, and both are cheap to refuse:
 *
 *  - the OPTIMISTIC PROMPT BUBBLE (`pending-<ts>`, built in `App.tsx`). It is
 *    client-side only; the first `messages.list` refetch rebuilds the list from
 *    the server and drops it for the real id, so an anchor taken while the
 *    transcript had not caught up yet was guaranteed to die.
 *  - an id that is not in the transcript at all, which can only be a transient
 *    render state.
 *
 * A later death (revert, fork, a pruned history) is covered by the candidate
 * ladder in `resolveFormAnchor`: the card falls through to a still-present
 * message instead of jumping to the tail.
 *
 * That ladder is FROZEN: it is written once, when the answer is submitted, and
 * a resolved form leaves `pendingForms` immediately, so nothing ever captures
 * an anchor for it again. A ladder that was empty or entirely dead at that
 * instant therefore stayed dead forever, and `resolveFormAnchor` kept returning
 * undefined - which is the trailing stack, the last child of the feed, below
 * every later message. That is the pinned card. `placeResolvedForm` is the
 * repair: `nextAnchorRung` derives a rung from the live transcript, and the
 * caller appends it once and freezes there, so the card has a home and never
 * drifts.
 */

/** Client-side optimistic id prefix. Never durable: the server mints its own. */
const OPTIMISTIC_ID_PREFIX = "pending-";

/** True when an id can still be present in a later transcript snapshot. */
export function isDurableMessageID(id: string | undefined): id is string {
  return typeof id === "string" && id.length > 0 && !id.startsWith(OPTIMISTIC_ID_PREFIX);
}

/**
 * Record where a form first appeared, but only with an id that can survive:
 * a real, currently-present message. A rejected candidate is not cached, so
 * the next render (the refetch that mints the real id) captures the anchor.
 */
export function captureFormAnchor(
  anchors: Map<string, string[]>,
  formID: string,
  latestMessageID: string | undefined,
  liveMessageIDs: ReadonlySet<string>,
): void {
  if (anchors.has(formID)) return;
  if (!isDurableMessageID(latestMessageID)) return;
  if (!liveMessageIDs.has(latestMessageID)) return;
  anchors.set(formID, [latestMessageID]);
}

/**
 * First candidate still in the transcript, else undefined. Undefined means the
 * card has no home in the transcript and renders in the trailing stack.
 */
export function resolveFormAnchor(
  candidates: readonly string[] | undefined,
  liveMessageIDs: ReadonlySet<string>,
): string | undefined {
  if (!candidates) return undefined;
  for (const id of candidates) {
    if (isDurableMessageID(id) && liveMessageIDs.has(id)) return id;
  }
  return undefined;
}

/**
 * The rung to append when a resolved card's frozen ladder has no live rung.
 *
 * Two tiers, most faithful first, so a card that lost its anchor still lands
 * where it can still be read as part of the conversation:
 *
 *  1. the newest **user** message in the transcript. `Feed` groups messages
 *     into turns on user messages, so anchoring to one is anchoring to a turn -
 *     the card sits in the turn that asked, after the prompt.
 *  2. the newest durable message. Bottom of the transcript, but it scrolls with
 *     the rest of the feed instead of being pinned under it.
 *
 * Both lists are caller-owned and already filtered to durable ids, so the
 * `isDurableMessageID` guard is a type-narrowing formality here. A rung already
 * in `stored` is never re-derived: the caller appends once and then resolves,
 * so a moving transcript cannot drag the card down with it.
 */
export function nextAnchorRung(
  stored: readonly string[],
  liveUserIDs: readonly string[],
  liveMessageIDs: readonly string[],
): string | undefined {
  const turn = lastNewerThan(liveUserIDs, stored);
  if (turn !== undefined) return turn;
  return lastNewerThan(liveMessageIDs, stored);
}

function lastNewerThan(
  candidates: readonly string[],
  stored: readonly string[],
): string | undefined {
  for (let i = candidates.length - 1; i >= 0; i--) {
    const id = candidates[i];
    if (isDurableMessageID(id) && !stored.includes(id)) return id;
  }
  return undefined;
}

/**
 * Where a resolved form's answer card belongs, or undefined when the transcript
 * has no durable message at all (the caller then keeps it in the trailing
 * stack, so it degrades rather than disappears).
 *
 * Grow once, then freeze. The ladder is the union of `stored` and whatever
 * `anchors` has derived so far, with **stored first**: a stored rung is the
 * real position and must outrank a derived one, including one that only turns
 * up on a later render (the server had not minted the message id yet at submit
 * time). Once the union has a live rung it is returned as-is, so a repaired
 * card stops moving as the conversation grows. `anchors` is written only when a
 * repair was actually needed, so a card that never lost its anchor is untouched.
 *
 * Kept out of the component so the sequence is unit-testable - it is a
 * render-body ref mutation, which cannot be reached from a test.
 */
export function placeResolvedForm(
  anchors: Map<string, string[]>,
  formID: string,
  stored: readonly string[],
  liveUserIDs: readonly string[],
  liveMessageIDs: readonly string[],
): string | undefined {
  const live = new Set(liveMessageIDs);
  const derived = anchors.get(formID);
  const ladder = derived ? dedupe([...stored, ...derived]) : dedupe(stored);
  const anchored = resolveFormAnchor(ladder, live);
  if (anchored !== undefined) return anchored;
  const rung = nextAnchorRung(ladder, liveUserIDs, liveMessageIDs);
  if (rung === undefined) return undefined;
  anchors.set(formID, [...ladder, rung]);
  return rung;
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}
