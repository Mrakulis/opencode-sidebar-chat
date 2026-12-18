/**
 * Pure OpenCode V2 form logic (mirrors `@opencode/schema/form`): typed
 * defaults, `when` visibility, required gating, and the `Form.Answer`
 * serialization (`string | number | boolean | string[]`).
 *
 * Kept out of `FormCard.tsx` so plain node tests can load it (same pattern as
 * `lib/questions.ts`). Console/Android parity: a `multiselect` answer is a
 * `string[]`; skipped/optional-blank fields are omitted from the reply rather
 * than sent as a literal like "ignore".
 */

import type { WireFormField } from "../../src/protocol";

/** A `Form.Value` answer. */
export type FormValue = string | number | boolean | string[];
/** A `Form.Answer` map keyed by field key. */
export type FormAnswers = Record<string, FormValue>;

export function isExternal(field: WireFormField): boolean {
  return field.type === "external";
}

export function isBoolean(field: WireFormField): boolean {
  return field.type === "boolean";
}

export function isNumber(field: WireFormField): boolean {
  return field.type === "number" || field.type === "integer";
}

export function isMultiselect(field: WireFormField): boolean {
  return field.type === "multiselect";
}

export function hasOptions(field: WireFormField): boolean {
  return Array.isArray(field.options) && field.options.length > 0;
}

/** `string` free-form alongside options (server default true); multiselect false. */
export function allowsCustom(field: WireFormField): boolean {
  if (typeof field.custom === "boolean") return field.custom;
  return field.type === "string" || field.type === undefined;
}

/** Option wire value as the string the server expects (V2 `Form.Option.value`). */
export function optionValue(option: { value?: string | number | boolean; label?: string }): string {
  if (typeof option.value === "string") return option.value;
  if (typeof option.value === "number" || typeof option.value === "boolean") {
    return String(option.value);
  }
  return option.label ?? "";
}

/** Seed answers from each field's typed server default (arrays copied fresh). */
export function initialAnswers(fields: readonly WireFormField[]): FormAnswers {
  const out: FormAnswers = {};
  for (const f of fields) {
    const d = f.default;
    if (d === undefined) continue;
    out[f.key] = Array.isArray(d) ? [...d] : d;
  }
  return out;
}

/** Compare a `when` value against the current answer for a referenced field. */
function conditionMatches(
  actual: FormValue | undefined,
  expected: string | number | boolean,
): boolean {
  if (actual === undefined) return false;
  // Multiselect: `eq` means "selection includes value".
  if (Array.isArray(actual)) return actual.some((v) => v === String(expected));
  if (typeof actual === "boolean") return actual === expected;
  if (typeof actual === "number") {
    return typeof expected === "number" ? actual === expected : String(actual) === String(expected);
  }
  return actual === String(expected);
}

/** `when`: every condition must hold (AND); unanswered ⇒ false for eq/neq. */
export function isVisible(field: WireFormField, answers: FormAnswers): boolean {
  const when = field.when;
  if (!when || when.length === 0) return true;
  return when.every((c) => {
    const actual = answers[c.key];
    if (actual === undefined) return false; // unanswered is false for eq and neq
    const equal = conditionMatches(actual, c.value);
    return c.op === "neq" ? !equal : equal;
  });
}

/** Does the answer count as provided for validation/serialization? */
export function hasValue(field: WireFormField, value: FormValue | undefined): boolean {
  // A boolean is binary: `false` is a real answer, never "missing".
  if (isBoolean(field)) return true;
  if (isMultiselect(field) || Array.isArray(value)) {
    return Array.isArray(value) && value.length > 0;
  }
  if (isNumber(field)) {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean") return true;
  return typeof value === "string" && value.trim() !== "";
}

/**
 * Keys of required, visible fields with no valid answer. Optional fields are
 * skippable (left blank ⇒ omitted from the reply); `external` contributes no
 * answer and hidden (`when`-inactive) fields are neither required nor answered.
 */
export function missingRequired(
  fields: readonly WireFormField[],
  answers: FormAnswers,
): Set<string> {
  const missing = new Set<string>();
  for (const f of fields) {
    if (isExternal(f) || !f.required || !isVisible(f, answers)) continue;
    const v = answers[f.key];
    // A boolean is binary: `false` is a real answer, never "missing".
    if (isBoolean(f)) continue;
    if (isMultiselect(f)) {
      const n = Array.isArray(v) ? v.length : 0;
      const min = f.minItems ?? 1;
      const max = f.maxItems ?? Number.POSITIVE_INFINITY;
      if (n < min || n > max) missing.add(f.key);
      continue;
    }
    if (isNumber(f)) {
      const min = f.minimum ?? Number.NEGATIVE_INFINITY;
      const max = f.maximum ?? Number.POSITIVE_INFINITY;
      if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
        missing.add(f.key);
      }
      continue;
    }
    if (!hasValue(f, v)) missing.add(f.key);
  }
  return missing;
}

/**
 * Visible, answered fields serialized as a `Form.Answer`. Booleans always
 * serialize (absent ⇒ false); blank optionals, empty multiselects and
 * `external` links are omitted.
 */
export function buildAnswerPayload(
  fields: readonly WireFormField[],
  answers: FormAnswers,
): FormAnswers {
  const out: FormAnswers = {};
  for (const f of fields) {
    if (isExternal(f) || !isVisible(f, answers)) continue;
    const v = answers[f.key];
    if (isBoolean(f)) {
      out[f.key] = v === true;
      continue;
    }
    if (isMultiselect(f)) {
      if (Array.isArray(v) && v.length > 0) out[f.key] = [...v];
      continue;
    }
    if (isNumber(f)) {
      if (typeof v === "number" && Number.isFinite(v)) out[f.key] = v;
      continue;
    }
    if (Array.isArray(v)) {
      if (v.length > 0) out[f.key] = [...v];
      continue;
    }
    if (typeof v === "number") {
      if (Number.isFinite(v)) out[f.key] = v;
      continue;
    }
    if (typeof v === "boolean") {
      out[f.key] = v;
      continue;
    }
    if (typeof v === "string" && v.trim() !== "") out[f.key] = v;
  }
  return out;
}
