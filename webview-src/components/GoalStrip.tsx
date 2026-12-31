import type { GoalState } from "../../src/goalState";

interface Props {
  goal: GoalState;
  onAction(action: "pause" | "resume" | "clear"): void;
}

const STATUS_LABEL: Record<GoalState["status"], string> = {
  active: "active",
  paused: "paused",
  complete: "reached",
};

/**
 * The session's active goal, as the 2.7 goal plugin reports it. One compact
 * line above the composer; pause/resume/clear go through the plugin's own
 * `/goal` command, so the daemon remains the single owner of the state.
 */
export function GoalStrip({ goal, onAction }: Props) {
  return (
    <div className={`goal-strip goal-${goal.status}`}>
      <span className="goal-badge" title={`Goal ${STATUS_LABEL[goal.status]}`}>
        Goal · {STATUS_LABEL[goal.status]}
      </span>
      <span className="goal-objective" title={goal.objective}>
        {goal.objective}
      </span>
      {goal.maxRounds > 0 && (
        <span
          className="goal-rounds"
          title={`Continuations used: ${goal.rounds} of ${goal.maxRounds}`}
        >
          {goal.rounds}/{goal.maxRounds}
        </span>
      )}
      {goal.status === "active" && (
        <button
          type="button"
          className="chip"
          title="Pause this goal"
          onClick={() => onAction("pause")}
        >
          pause
        </button>
      )}
      {goal.status === "paused" && (
        <button
          type="button"
          className="chip"
          title="Resume this goal"
          onClick={() => onAction("resume")}
        >
          resume
        </button>
      )}
      <button
        type="button"
        className="chip"
        title="Clear this goal"
        onClick={() => onAction("clear")}
      >
        clear
      </button>
    </div>
  );
}
