import type { InboxReplaceInput, InboxReplaceResult } from "../../src/protocol";
import type { FollowUpItem } from "./inbox";

export type { InboxReplaceInput, InboxReplaceResult };

const COUNTER_CHARS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastTimestamp = 0;
let counter = 0;

/** Browser-safe equivalent of OpenCode's ascending `msg_` identifier. */
export function createInboxReplacementID(): string {
  const timestamp = Date.now();
  if (timestamp !== lastTimestamp) {
    lastTimestamp = timestamp;
    counter = 0;
  }
  counter += 1;
  let current = BigInt(timestamp) * 0x1000n + BigInt(counter);
  const bytes: string[] = [];
  for (let index = 0; index < 6; index++) {
    bytes.push(
      Number((current >> BigInt(8 * (5 - index))) & 0xffn)
        .toString(16)
        .padStart(2, "0"),
    );
  }
  const random = new Uint8Array(14);
  crypto.getRandomValues(random);
  for (const byte of random) bytes.push(COUNTER_CHARS[byte % COUNTER_CHARS.length]!);
  return `msg_${bytes.join("")}`;
}

/**
 * Pick the queue row the TUI's empty-Enter action should send. Pending steers
 * are already targeting an active run and are deliberately excluded.
 */
export function firstQueuedFollowUp(items: readonly FollowUpItem[]): FollowUpItem | undefined {
  return orderedQueuedFollowUps(items)[0];
}

/** Oldest queued row when the server omitted timestamps, otherwise FIFO order. */
function compareFollowUps(left: FollowUpItem, right: FollowUpItem): number {
  if (left.time !== undefined && right.time !== undefined) return left.time - right.time;
  if (left.time !== undefined) return -1;
  if (right.time !== undefined) return 1;
  return 0;
}

/** Queue rows in the order the TUI will promote them. */
export function orderedQueuedFollowUps(items: readonly FollowUpItem[]): FollowUpItem[] {
  return items.filter((item) => item.delivery === "queue").sort(compareFollowUps);
}

/** Contextual action copy shared by the drawer and tests. */
export function inboxActionLabels(item: FollowUpItem, busy: boolean, firstQueued: boolean) {
  if (item.delivery === "steer") {
    return { primary: "Move to queue", secondary: "Remove" } as const;
  }
  if (!busy)
    return { primary: firstQueued ? "Send next" : "Send now", secondary: "Remove" } as const;
  return { primary: "Steer", secondary: "Remove" } as const;
}
