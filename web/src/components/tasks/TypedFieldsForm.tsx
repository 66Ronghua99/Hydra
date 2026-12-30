import React from "react";
import type { TaskFieldSchema } from "@hydra/protocol";
import { useTranslation, type TranslateFn } from "../../i18n/index.js";

export type BuildTypedFieldsResult =
  | { ok: true; fields: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validates and coerces raw string form inputs against a TaskFieldSchema map.
 * Shared by NewTaskModal and HumanFormAskCard to guarantee identical field parsing.
 */
export function buildTypedFieldsPayload(
  schemaMap: Record<string, TaskFieldSchema> | undefined,
  rawValues: Record<string, string>,
  t: TranslateFn,
  opts?: { enforceRequired?: boolean }
): BuildTypedFieldsResult {
  const fieldsPayload: Record<string, unknown> = {};
  if (!schemaMap) {
    return { ok: true, fields: fieldsPayload };
  }
  const enforceRequired = Boolean(opts?.enforceRequired);
  for (const [k, schema] of Object.entries(schemaMap)) {
    const hasExplicit = Object.prototype.hasOwnProperty.call(rawValues, k);
    const raw = (hasExplicit ? rawValues[k] ?? "" : "").trim();
    if (!raw) {
      if (schema.default !== undefined && schema.default !== null && schema.default !== "") {
        continue;
      }
      if (enforceRequired && schema.required) {
        return {
          ok: false,
          error: t("tasks.humanForm.requiredField", { field: k }),
        };
      }
      continue;
    }
    if (schema.type === "string[]") {
      const items = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (items.length === 0) {
        if (enforceRequired && schema.required) {
          return {
            ok: false,
            error: t("tasks.humanForm.requiredField", { field: k }),
          };
        }
        continue;
      }
      fieldsPayload[k] = items;
    } else if (schema.type === "boolean") {
      fieldsPayload[k] = raw === "true";
    } else if (schema.type === "number") {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        return {
          ok: false,
          error: t("tasks.newModal.invalidNumber", { field: k }),
        };
      }
      fieldsPayload[k] = num;
    } else {
      fieldsPayload[k] = raw;
    }
  }
  return { ok: true, fields: fieldsPayload };
}

export interface TypedFieldsFormProps {
  fields: Record<string, TaskFieldSchema>;
  values: Record<string, string>;
  onChange: (fieldName: string, nextValue: string) => void;
  heading?: string;
  disabled?: boolean;
  testIdPrefix?: string;
}

export function TypedFieldsForm({
  fields,
  values,
  onChange,
  heading,
  disabled = false,
  testIdPrefix = "typed-field",
}: TypedFieldsFormProps) {
  const { t } = useTranslation();
  const entries = Object.entries(fields);
  if (entries.length === 0) return null;

  return (
    <div className="space-y-2 rounded-xl border border-line-subtle bg-surface-subtle p-3">
      {heading && (
        <div className="text-[10.5px] font-medium uppercase tracking-wider text-fg-muted">
          {heading}
        </div>
      )}
      {entries.map(([fname, fschema]) => {
        const defaultStr = fschema.default !== undefined ? String(fschema.default) : "";
        const val = values[fname] ?? "";
        const selectVal = Object.prototype.hasOwnProperty.call(values, fname) ? val : defaultStr;
        const fieldTestId = `${testIdPrefix}-${fname}`;
        return (
          <label key={fname} className="block space-y-1 text-xs">
            <span className="text-fg-secondary font-mono text-[11px]">
              {fname}
              {fschema.required && <span className="text-warning ml-0.5">*</span>}
              {fschema.description && (
                <span className="font-sans text-fg-muted ml-1.5">— {fschema.description}</span>
              )}
            </span>
            {fschema.type === "enum" && fschema.values ? (
              <select
                data-testid={fieldTestId}
                disabled={disabled}
                value={selectVal}
                onChange={(e) => onChange(fname, e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg disabled:opacity-50"
              >
                <option value="">{t("tasks.newModal.defaultOption")}</option>
                {fschema.values.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
              </select>
            ) : fschema.type === "boolean" ? (
              <select
                data-testid={fieldTestId}
                disabled={disabled}
                value={selectVal}
                onChange={(e) => onChange(fname, e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg disabled:opacity-50"
              >
                <option value="">{t("tasks.newModal.defaultOption")}</option>
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : (
              <input
                type="text"
                data-testid={fieldTestId}
                disabled={disabled}
                required={Boolean(fschema.required && fschema.default === undefined)}
                placeholder={
                  fschema.type === "string[]"
                    ? t("tasks.newModal.commaSeparatedPlaceholder")
                    : fschema.default !== undefined
                      ? String(fschema.default)
                      : fschema.type
                }
                value={val}
                onChange={(e) => onChange(fname, e.target.value)}
                className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint disabled:opacity-50"
              />
            )}
          </label>
        );
      })}
    </div>
  );
}
