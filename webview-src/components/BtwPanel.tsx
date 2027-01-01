import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "../lib/failure";
import { renderMarkdown } from "../lib/markdown";
import { rpc } from "../lib/rpc";

/**
 * The `/btw` side-question tab. It lives in its own WebviewPanel created by
 * `src/auxPanels.ts`, never in the chat feed: `session.generate` does not
 * mutate the session, so each question/answer card is a scratchpad aside from
 * the conversation. Questions arrive as `{ type: "btwAsk", question }` from
 * the host (queued until this script sends `{ type: "hello" }`).
 */

export interface BtwPanelData {
  sessionID?: string;
  sessionTitle?: string;
}

type BtwStatus = "loading" | "done" | "error";

interface BtwItem {
  id: number;
  question: string;
  status: BtwStatus;
  answer?: string;
  error?: string;
}

function AnswerCard({ item, onRetry }: { item: BtwItem; onRetry(): void }) {
  const [copyState, setCopyState] = useState<"idle" | "ok" | "error">("idle");
  const copy = async (): Promise<void> => {
    if (!item.answer?.trim()) return;
    try {
      await rpc.call("transcript.copy", { markdown: item.answer });
      setCopyState("ok");
    } catch {
      setCopyState("error");
    }
  };
  const hasAnswer = item.status === "done" && (item.answer ?? "").trim().length > 0;
  return (
    <article className="btw-card">
      <div className="btw-card-q">
        <span className="btw-q-label">Question</span>
        <div className="btw-q-text">{item.question}</div>
      </div>
      <div className="btw-card-a" aria-live="polite">
        {item.status === "loading" && (
          <div className="btw-loading" role="status" aria-live="polite">
            Asking the model…
          </div>
        )}
        {item.status === "error" && (
          <div className="btw-panel-error" role="alert">
            {item.error ?? "The question could not be answered."}
          </div>
        )}
        {hasAnswer && (
          <div
            className="md"
            // renderMarkdown sanitizes with DOMPurify; same renderer as chat.
            dangerouslySetInnerHTML={{ __html: renderMarkdown(item.answer ?? "") }}
          />
        )}
        {item.status === "done" && !hasAnswer && (
          <div className="btw-empty">No answer came back.</div>
        )}
        {(item.status === "error" || (item.status === "done" && !hasAnswer)) && (
          <div className="btw-card-actions">
            <button type="button" className="chip" onClick={onRetry}>
              retry
            </button>
          </div>
        )}
        {hasAnswer && (
          <div className="btw-card-actions">
            <button
              type="button"
              className="chip"
              title="Copy this answer"
              disabled={copyState === "ok"}
              onClick={() => void copy()}
            >
              {copyState === "ok" ? "copied" : copyState === "error" ? "copy failed" : "copy"}
            </button>
          </div>
        )}
      </div>
    </article>
  );
}

export function BtwPanel({ data }: { data: BtwPanelData }) {
  const [items, setItems] = useState<BtwItem[]>([]);
  const [draft, setDraft] = useState("");
  const nextIdRef = useRef(1);
  const sessionID = data.sessionID?.trim() ?? "";

  const ask = useCallback(
    async (question: string) => {
      const id = nextIdRef.current++;
      const clean = question.trim();
      if (!clean) return;
      if (!sessionID) {
        setItems((prev) => [
          ...prev,
          {
            id,
            question: clean,
            status: "error",
            error: "No session is available for this side question. Reopen it from a conversation.",
          },
        ]);
        return;
      }
      setItems((prev) => [...prev, { id, question: clean, status: "loading" }]);
      try {
        const res = await rpc.call<{ text?: string }>("btw.ask", {
          sessionID,
          question: clean,
        });
        const answer = typeof res?.text === "string" ? res.text : "";
        setItems((prev) =>
          prev.map((item) => (item.id === id ? { ...item, status: "done", answer } : item)),
        );
      } catch (error) {
        setItems((prev) =>
          prev.map((item) =>
            item.id === id
              ? {
                  ...item,
                  status: "error",
                  error: errorMessage(error),
                }
              : item,
          ),
        );
      }
    },
    [sessionID],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent): void => {
      // Only accept host messages from the parent or own window (defense in depth).
      if (event.source && event.source !== window && event.source !== window.parent) return;
      const incoming = event.data as { type?: unknown; question?: unknown } | undefined;
      if (
        incoming &&
        typeof incoming === "object" &&
        incoming.type === "btwAsk" &&
        typeof incoming.question === "string" &&
        incoming.question.trim().length > 0
      ) {
        void ask(incoming.question);
      }
    };
    window.addEventListener("message", onMessage);
    // Tell the host the panel is listening; it flushes queued questions on this.
    rpc.postMessageToHost({ type: "hello" });
    return () => window.removeEventListener("message", onMessage);
  }, [ask]);

  const submit = (): void => {
    const question = draft.trim();
    if (!question) return;
    setDraft("");
    void ask(question);
  };

  const retry = (item: BtwItem): void => {
    setItems((prev) => prev.filter((entry) => entry.id !== item.id));
    void ask(item.question);
  };

  const title = data.sessionTitle?.trim();
  return (
    <div className="btw-panel">
      <header className="btw-panel-head">
        <div className="btw-panel-eyebrow">Side question</div>
        <h1>{title || "Not added to the conversation"}</h1>
        {title && (
          <p className="btw-panel-sub">
            Asked aside from this conversation. Nothing here is added to its transcript.
          </p>
        )}
      </header>
      <div className="btw-panel-scroll">
        <div className="btw-panel-inner">
          {items.length === 0 && (
            <div className="btw-empty" role="status" aria-live="polite">
              Waiting for the question…
            </div>
          )}
          {items.map((item) => (
            <AnswerCard key={item.id} item={item} onRetry={() => retry(item)} />
          ))}
        </div>
      </div>
      <form
        className="btw-panel-form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <div className="btw-panel-form-inner">
          <label htmlFor="btw-followup">Ask another side question</label>
          <div className="btw-panel-form-row">
            <textarea
              id="btw-followup"
              rows={2}
              placeholder="Ask about this conversation without adding to it…"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submit();
                }
              }}
            />
            <button type="submit" className="chip primary" disabled={!draft.trim()}>
              ask
            </button>
          </div>
          <p className="btw-panel-sub">Enter asks · Shift+Enter adds a line</p>
        </div>
      </form>
    </div>
  );
}
