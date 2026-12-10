import { useCallback, useEffect, useRef, type RefObject } from "react";
import { applyShellOutput } from "./deltas";
import { rpc, type AnyMessage } from "./rpc";

export interface ShellWatches {
  /**
   * Follow a running shell tool's output. The event only names the shell, so the
   * text comes from `shell.output` once a second until the tool reports done
   * (`session.tool.success` / `.failed`), the shell disappears, or a 15 minute
   * cap passes. A missed completion event is harmless: the REST refresh shows
   * the final output anyway.
   */
  watchShellOutput(
    shellID: string,
    assistantMessageID: string,
    toolID?: string,
    directory?: string,
  ): void;
  /** Stop polling one shell tool (its tool call id, which is the map key). */
  stopShellWatch(key: string): void;
}

/**
 * Shell-output pollers, keyed by tool call id: `session.tool.progress` carries
 * only `metadata.shellID`, so the output has to be read from the shell route
 * while the tool runs.
 *
 * Extracted from `App` so the polling lifecycle (interval map, 15 minute cap,
 * unmount cleanup) is not tangled into the component's own state.
 */
export function useShellWatches(
  messagesRef: RefObject<AnyMessage[]>,
  setMessages: (next: AnyMessage[]) => void,
): ShellWatches {
  const watchesRef = useRef(new Map<string, ReturnType<typeof setInterval>>());

  const stopShellWatch = useCallback((key: string) => {
    const timer = watchesRef.current.get(key);
    if (timer !== undefined) {
      clearInterval(timer);
      watchesRef.current.delete(key);
    }
  }, []);

  const watchShellOutput = useCallback(
    (shellID: string, assistantMessageID: string, toolID?: string, directory?: string) => {
      const key = toolID ?? shellID;
      if (watchesRef.current.has(key)) return;
      const started = Date.now();
      const timer = setInterval(() => {
        void (async () => {
          if (Date.now() - started > 15 * 60_000) {
            stopShellWatch(key);
            return;
          }
          try {
            const res = await rpc.call<{ output?: string }>("shell.output", {
              id: shellID,
              ...(directory ? { directory } : {}),
            });
            const next = applyShellOutput(messagesRef.current, {
              assistantMessageID,
              toolID,
              output: res?.output ?? "",
            });
            if (next) {
              messagesRef.current = next;
              setMessages(next);
            }
          } catch {
            stopShellWatch(key); // the shell is gone; the snapshot carries the rest
          }
        })();
      }, 1000);
      watchesRef.current.set(key, timer);
    },
    [messagesRef, setMessages, stopShellWatch],
  );

  // Every poller belongs to this view.
  useEffect(() => {
    const watches = watchesRef.current;
    return () => {
      for (const timer of watches.values()) clearInterval(timer);
      watches.clear();
    };
  }, []);

  return { watchShellOutput, stopShellWatch };
}
