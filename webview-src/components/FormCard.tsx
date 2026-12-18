import { useState } from "react";
import type { WireForm, WireFormField } from "../../src/protocol";
import { rpc } from "../lib/rpc";
import {
  allowsCustom,
  buildAnswerPayload,
  hasOptions,
  initialAnswers,
  isBoolean,
  isExternal,
  isMultiselect,
  isNumber,
  isVisible,
  missingRequired,
  optionValue,
  type FormAnswers,
  type FormValue,
} from "../lib/forms";

/**
 * Native GUI rendering of an agent form request (V2 `form.created`). The form
 * is the answer path for the `question` tool too: `form.reply` resolves the run
 * (no steer/busy). One Submit sends every field as a single `Form.Answer`.
 */
export type FormResolution = "submitted" | "cancelled";

export function FormCard({
  form,
  onResolved,
}: {
  form: WireForm;
  onResolved?: (form: WireForm, values: FormAnswers, outcome: FormResolution) => void;
}) {
  const [values, setValues] = useState<FormAnswers>(() => initialAnswers(form.fields));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  const visible = form.fields.filter((f) => isVisible(f, values));
  const missing = missingRequired(form.fields, values);

  const setValue = (key: string, v: FormValue | undefined): void => {
    setValues((prev) => {
      const next = { ...prev };
      if (v === undefined) delete next[key];
      else next[key] = v;
      return next;
    });
  };

  const submit = async (): Promise<void> => {
    if (busy || missing.size > 0) return;
    setBusy(true);
    setError(undefined);
    try {
      const answer = buildAnswerPayload(form.fields, values);
      await rpc.call("form.reply", {
        sessionID: form.sessionID,
        formID: form.id,
        answer,
      });
      onResolved?.(form, answer, "submitted");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      await rpc.call("form.cancel", {
        sessionID: form.sessionID,
        formID: form.id,
      });
      onResolved?.(form, { ...values }, "cancelled");
    } catch {
      /* best-effort */
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="perm-card"
      data-action="form"
      style={{ borderLeftColor: "var(--oc2-question)" }}
    >
      <div className="perm-header">
        <span
          className="perm-badge"
          style={{
            color: "var(--oc2-question)",
            borderColor: "var(--oc2-tool-shell-dim)",
          }}
        >
          question
        </span>
        <span>{form.title}</span>
      </div>
      <div className="oc2-form-fields">
        {visible.map((f) => (
          <FormFieldRow
            key={f.key}
            field={f}
            value={values[f.key]}
            onChange={(v) => setValue(f.key, v)}
            onSubmit={() => void submit()}
          />
        ))}
      </div>
      {missing.size > 0 && (
        <div className="perm-hint">
          {missing.size} required field{missing.size === 1 ? "" : "s"} remaining
        </div>
      )}
      {error && <div className="composer-error">{error}</div>}
      <div
        className="perm-actions"
        style={{
          borderTop: "1px solid var(--oc2-border)",
          paddingTop: "8px",
          marginTop: "4px",
        }}
      >
        <button type="button" className="danger" disabled={busy} onClick={() => void cancel()}>
          Cancel
        </button>
        <button
          type="button"
          className="primary"
          disabled={busy || missing.size > 0}
          onClick={() => void submit()}
        >
          Submit
        </button>
      </div>
    </div>
  );
}

/** Read-only transcript card for a form that was answered successfully. */
export function FormAnswerCard({ form, values }: { form: WireForm; values: FormAnswers }) {
  const visible = form.fields.filter((field) => isVisible(field, values));
  return (
    <div
      className="perm-card form-resolved"
      data-action="form"
      style={{ borderLeftColor: "var(--oc2-question)" }}
    >
      <div className="perm-header">
        <span
          className="perm-badge"
          style={{
            color: "var(--oc2-question)",
            borderColor: "var(--oc2-tool-shell-dim)",
          }}
        >
          answered
        </span>
        <span>{form.title}</span>
      </div>
      <div className="oc2-form-fields">
        {visible.length > 0 ? (
          visible.map((field) => (
            <FormAnswerRow key={field.key} field={field} value={values[field.key]} />
          ))
        ) : (
          <div className="form-answer-empty">No answer fields were submitted.</div>
        )}
      </div>
      <div className="form-answer-footer">Answered</div>
    </div>
  );
}

function answerOptionLabel(field: WireFormField, value: string): string {
  const option = field.options?.find((candidate) => optionValue(candidate) === value);
  return option?.label ?? value;
}

function answerLabel(field: WireFormField, value: FormValue | undefined): string {
  if (isExternal(field)) return field.description ?? field.url ?? "External link";
  if (value === undefined) return field.required ? "Not answered" : "Skipped";
  if (isBoolean(field)) return value === true ? "Yes" : "No";
  if (Array.isArray(value)) {
    return value.length > 0
      ? value.map((item) => answerOptionLabel(field, item)).join(", ")
      : "Skipped";
  }
  if (hasOptions(field)) return answerOptionLabel(field, String(value));
  return String(value);
}

function FormAnswerRow({ field, value }: { field: WireFormField; value: FormValue | undefined }) {
  const label = (
    <label className="oc2-form-label" title={field.description}>
      {field.title}
      {field.required ? " *" : ""}
    </label>
  );
  const values = isMultiselect(field) && Array.isArray(value) ? value : undefined;
  return (
    <div className="oc2-form-row oc2-form-col">
      {label}
      {values && values.length > 0 ? (
        <div className="oc2-cards">
          {values.map((item) => (
            <div className="oc2-card selected form-answer-value" key={item}>
              <span className="oc2-card-mark">☑</span>
              <span className="oc2-card-body">
                <span className="oc2-card-label">{answerOptionLabel(field, item)}</span>
              </span>
            </div>
          ))}
        </div>
      ) : (
        <div className="oc2-card selected form-answer-value">
          <span className="oc2-card-mark">✓</span>
          <span className="oc2-card-body">
            <span className="oc2-card-label">{answerLabel(field, value)}</span>
          </span>
        </div>
      )}
    </div>
  );
}

function FormFieldRow({
  field,
  value,
  onChange,
  onSubmit,
}: {
  field: WireFormField;
  value: FormValue | undefined;
  /** `undefined` clears the field (e.g. a number input emptied by the user). */
  onChange(v: FormValue | undefined): void;
  onSubmit?: () => void;
}) {
  const label = (
    <label className="oc2-form-label" title={field.description}>
      {field.title}
      {field.required ? " *" : ""}
    </label>
  );
  const skip = field.required ? undefined : () => onChange(undefined);

  if (isExternal(field)) {
    return (
      <div className="oc2-form-row oc2-form-col">
        {label}
        <button
          type="button"
          className="chip"
          title={field.url}
          onClick={() => void rpc.call("url.open", { url: field.url }).catch(() => undefined)}
        >
          {field.description ?? field.url}
        </button>
      </div>
    );
  }

  if (isBoolean(field)) {
    return (
      <div className="oc2-form-row oc2-form-check">
        <input
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
      </div>
    );
  }

  if (isMultiselect(field)) {
    return (
      <div className="oc2-form-row oc2-form-col">
        {label}
        <MultiCards field={field} value={value} onChange={onChange} />
      </div>
    );
  }

  // `string` with options is a single-select choice (V2 `StringField.options`).
  if (hasOptions(field)) {
    return (
      <div className="oc2-form-row oc2-form-col">
        {label}
        <OptionCards field={field} value={value} onChange={onChange} onSubmit={onSubmit} />
      </div>
    );
  }

  const numeric = isNumber(field);
  return (
    <div className="oc2-form-row">
      {label}
      <div className="oc2-form-control">
        <input
          className="search"
          type={numeric ? "number" : "text"}
          inputMode={numeric ? "decimal" : undefined}
          min={numeric ? field.minimum : undefined}
          max={numeric ? field.maximum : undefined}
          step={field.type === "integer" ? 1 : undefined}
          minLength={!numeric ? field.minLength : undefined}
          maxLength={!numeric ? field.maxLength : undefined}
          pattern={!numeric ? field.pattern : undefined}
          placeholder={field.placeholder ?? field.description}
          value={
            value === undefined || Array.isArray(value) || isBoolean(field) ? "" : String(value)
          }
          onChange={(e) =>
            onChange(
              numeric
                ? // Clearing the field must clear the value, not submit 0.
                  e.target.value === ""
                  ? undefined
                  : Number(e.target.value)
                : e.target.value === ""
                  ? undefined
                  : e.target.value,
            )
          }
        />
        {skip && (
          <button type="button" className="chip" onClick={skip}>
            Skip
          </button>
        )}
      </div>
    </div>
  );
}

/** Single-select option list: radio cards + optional free-form "Other". */
function OptionCards({
  field,
  value,
  onChange,
  onSubmit,
}: {
  field: WireFormField;
  value: FormValue | undefined;
  onChange(v: FormValue | undefined): void;
  onSubmit?: () => void;
}) {
  const options = field.options ?? [];
  const selected = typeof value === "string" && value !== "" ? value : undefined;
  const custom = allowsCustom(field);
  const isOption = (v: string | undefined): boolean =>
    v !== undefined && options.some((o) => optionValue(o) === v);
  // Free-form "Other" is active when the value is set but isn't an option.
  const [otherOpen, setOtherOpen] = useState<boolean>(
    () => selected !== undefined && !isOption(selected),
  );
  const skipped = selected === undefined && !otherOpen;

  return (
    <div className="oc2-cards">
      {options.map((o, i) => {
        const v = optionValue(o);
        const isSel = !otherOpen && selected === v;
        return (
          <button
            key={i}
            type="button"
            className={`oc2-card${isSel ? " selected" : ""}`}
            onClick={() => {
              setOtherOpen(false);
              onChange(v);
            }}
          >
            <span className="oc2-card-mark">{isSel ? "●" : "○"}</span>
            <span className="oc2-card-body">
              <span className="oc2-card-label">{o.label ?? v}</span>
              {o.description ? <span className="oc2-card-desc">{o.description}</span> : null}
            </span>
          </button>
        );
      })}
      {custom && (
        <button
          type="button"
          className={`oc2-card${otherOpen ? " selected" : ""}`}
          onClick={() => {
            setOtherOpen(true);
            if (isOption(selected)) onChange(undefined);
          }}
        >
          <span className="oc2-card-mark">{otherOpen ? "●" : "○"}</span>
          <span className="oc2-card-body">
            <span className="oc2-card-label">Other…</span>
          </span>
        </button>
      )}
      {custom && otherOpen && (
        <input
          className="search oc2-card-input"
          type="text"
          autoFocus
          placeholder={field.placeholder ?? "Type your answer"}
          value={typeof value === "string" ? value : ""}
          onChange={(e) => onChange(e.target.value || undefined)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey) {
              e.preventDefault();
              onSubmit?.();
            }
          }}
        />
      )}
      {!field.required && (
        <button
          type="button"
          className={`oc2-card skip${skipped ? " selected" : ""}`}
          onClick={() => {
            setOtherOpen(false);
            onChange(undefined);
          }}
        >
          <span className="oc2-card-mark">{skipped ? "●" : "○"}</span>
          <span className="oc2-card-body">
            <span className="oc2-card-label">Skip</span>
          </span>
        </button>
      )}
    </div>
  );
}

/** Multi-select option list: checkbox cards + optional free-form additions. */
function MultiCards({
  field,
  value,
  onChange,
}: {
  field: WireFormField;
  value: FormValue | undefined;
  onChange(v: FormValue | undefined): void;
}) {
  const options = field.options ?? [];
  const selected = Array.isArray(value) ? value : [];
  const custom = allowsCustom(field);
  const max = field.maxItems;
  const atMax = typeof max === "number" && selected.length >= max;
  const optionValues = new Set(options.map(optionValue));
  const extra = selected.filter((s) => !optionValues.has(s));
  const [text, setText] = useState("");

  const toggle = (v: string): void => {
    if (selected.includes(v)) onChange(selected.filter((x) => x !== v));
    else if (!atMax) onChange([...selected, v]);
  };

  return (
    <div className="oc2-cards">
      {options.map((o, i) => {
        const v = optionValue(o);
        const isSel = selected.includes(v);
        return (
          <button
            key={i}
            type="button"
            disabled={!isSel && atMax}
            className={`oc2-card${isSel ? " selected" : ""}`}
            onClick={() => toggle(v)}
          >
            <span className="oc2-card-mark">{isSel ? "☑" : "☐"}</span>
            <span className="oc2-card-body">
              <span className="oc2-card-label">{o.label ?? v}</span>
              {o.description ? <span className="oc2-card-desc">{o.description}</span> : null}
            </span>
          </button>
        );
      })}
      {extra.map((v) => (
        <div key={v} className="oc2-card selected">
          <span className="oc2-card-mark">☑</span>
          <span className="oc2-card-body">
            <span className="oc2-card-label">{v}</span>
          </span>
          <button
            type="button"
            className="chip"
            onClick={() => onChange(selected.filter((x) => x !== v))}
          >
            Remove
          </button>
        </div>
      ))}
      {custom && (
        <div className="oc2-card-add">
          <input
            className="search"
            type="text"
            placeholder="Other answer…"
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
          <button
            type="button"
            className="chip"
            disabled={text.trim() === "" || atMax}
            onClick={() => {
              const v = text.trim();
              if (v && !selected.includes(v)) onChange([...selected, v]);
              setText("");
            }}
          >
            Add
          </button>
        </div>
      )}
      {!field.required && (
        <button
          type="button"
          className={`oc2-card skip${selected.length === 0 ? " selected" : ""}`}
          onClick={() => onChange(undefined)}
        >
          <span className="oc2-card-mark">{selected.length === 0 ? "●" : "○"}</span>
          <span className="oc2-card-body">
            <span className="oc2-card-label">Skip</span>
          </span>
        </button>
      )}
      {typeof field.minItems === "number" && selected.length < field.minItems && (
        <div className="q-note">Select at least {field.minItems}.</div>
      )}
    </div>
  );
}
