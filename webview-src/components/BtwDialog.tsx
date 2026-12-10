import { Drawer } from "./Drawer";
import { renderMarkdown } from "../lib/markdown";

interface BtwDialogProps {
  question: string;
  answer: string;
  error?: string;
  onCopy(): void;
  onClose(): void;
}

/**
 * The `/btw` side-question answer. Deliberately a modal and NOT a feed entry:
 * `session.generate` does not mutate the session, so the answer must never look
 * like part of the conversation. Reuses the shared Drawer surface (backdrop,
 * Esc, focus trap, scrolling) so it behaves like every other overlay.
 */
export function BtwDialog({ question, answer, error, onCopy, onClose }: BtwDialogProps) {
  const hasAnswer = !error && answer.trim().length > 0;
  return (
    <Drawer
      title="/btw"
      onClose={onClose}
      className="btw-dialog"
      actions={
        hasAnswer ? (
          <button type="button" className="chip" title="Copy answer" onClick={onCopy}>
            copy
          </button>
        ) : undefined
      }
    >
      <div className="btw-question">{question}</div>
      {error ? (
        <div className="btw-error" role="alert">
          {error}
        </div>
      ) : hasAnswer ? (
        <div
          className="md btw-answer"
          dangerouslySetInnerHTML={{ __html: renderMarkdown(answer) }}
        />
      ) : (
        <div className="btw-empty">No answer came back.</div>
      )}
    </Drawer>
  );
}
