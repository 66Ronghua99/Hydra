import React, { useMemo, useState } from "react";
import { ArrowRight, CheckCircle2, User, XCircle } from "lucide-react";
import type { TaskAskItem, TaskFieldSchema } from "@hydra/protocol";
import { useTranslation } from "../../i18n/index.js";
import { formatContextChips } from "./tasksUtils.js";
import { TypedFieldsForm, buildTypedFieldsPayload } from "./TypedFieldsForm.js";

export interface ParsedHumanFormContext {
  formFields: Record<string, TaskFieldSchema>;
  allowedEmits: string[];
  inputFields: Record<string, unknown>;
  botName?: string;
}

export function parseHumanFormContext(
  ctx: Record<string, unknown> | undefined
): ParsedHumanFormContext {
  const formFields: Record<string, TaskFieldSchema> = {};
  const rawFields = ctx?.form_fields;
  if (rawFields && typeof rawFields === "object" && !Array.isArray(rawFields)) {
    for (const [k, v] of Object.entries(rawFields as Record<string, unknown>)) {
      if (v && typeof v === "object" && !Array.isArray(v)) {
        const rec = v as Record<string, unknown>;
        formFields[k] = {
          type: typeof rec.type === "string" ? rec.type : "string",
          required: Boolean(rec.required),
          default: rec.default,
          values: Array.isArray(rec.values)
            ? rec.values.filter((item): item is string => typeof item === "string")
            : undefined,
          description: typeof rec.description === "string" ? rec.description : undefined,
        };
      }
    }
  }

  const allowedEmits: string[] = [];
  if (Array.isArray(ctx?.allowed_emits)) {
    for (const item of ctx.allowed_emits) {
      if (typeof item === "string" && item.trim()) {
        allowedEmits.push(item.trim());
      }
    }
  }

  const inputFields: Record<string, unknown> = {};
  if (ctx?.input_fields && typeof ctx.input_fields === "object" && !Array.isArray(ctx.input_fields)) {
    Object.assign(inputFields, ctx.input_fields as Record<string, unknown>);
  }

  const botName = typeof ctx?.bot_name === "string" && ctx.bot_name.trim()
    ? ctx.bot_name.trim()
    : undefined;

  return { formFields, allowedEmits, inputFields, botName };
}

export interface HumanFormAskCardProps {
  ask: TaskAskItem;
  busy: boolean;
  onSubmitAction: (action: string, payload: unknown) => void | Promise<void>;
  compact?: boolean;
}

export function HumanFormAskCard({
  ask,
  busy,
  onSubmitAction,
  compact = false,
}: HumanFormAskCardProps) {
  const { t } = useTranslation();
  const parsed = useMemo(() => parseHumanFormContext(ask.context), [ask.context]);
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [validationErr, setValidationErr] = useState("");

  const inputChips = useMemo(() => formatContextChips(parsed.inputFields), [parsed.inputFields]);
  const emitTargets = parsed.allowedEmits.length > 0 ? parsed.allowedEmits : ["finish"];

  const handleBranchSubmit = (emitType: string) => {
    const res = buildTypedFieldsPayload(parsed.formFields, fieldValues, t, {
      enforceRequired: true,
    });
    if (!res.ok) {
      setValidationErr(res.error);
      return;
    }
    setValidationErr("");
    void onSubmitAction("resolve_task_ask", {
      ask_id: ask.id,
      decision: "submit",
      emit_type: emitType,
      fields: res.fields,
      note: note.trim() || undefined,
    });
  };

  const handleCancel = () => {
    setValidationErr("");
    void onSubmitAction("resolve_task_ask", {
      ask_id: ask.id,
      decision: "cancel",
      note: note.trim() || undefined,
    });
  };

  return (
    <div
      data-testid={`human-form-ask-${ask.id}`}
      className={compact ? "space-y-2" : "space-y-2.5"}
    >
      <p className="text-xs text-fg whitespace-pre-wrap">{ask.prompt}</p>

      {inputChips.length > 0 && (
        <div
          data-testid={`human-form-inputs-${ask.id}`}
          className="flex flex-wrap items-center gap-1.5"
        >
          <span className="text-[10px] font-medium uppercase tracking-wider text-fg-muted">
            {t("tasks.humanForm.inputsLabel")}
          </span>
          {inputChips.map((chip) => (
            <span
              key={chip.key}
              className="rounded border border-line bg-surface-subtle px-1.5 py-0.5 font-mono text-[10.5px] text-info"
            >
              {chip.key}: {chip.value}
            </span>
          ))}
        </div>
      )}

      {validationErr && (
        <div
          role="alert"
          data-testid={`human-form-error-${ask.id}`}
          className="rounded-lg border border-danger-line bg-danger-subtle px-2.5 py-1.5 text-xs text-danger"
        >
          {validationErr}
        </div>
      )}

      <TypedFieldsForm
        fields={parsed.formFields}
        values={fieldValues}
        disabled={busy}
        testIdPrefix={`human-form-field-${ask.id}`}
        heading={t("tasks.humanForm.fieldsHeading")}
        onChange={(fname, next) => {
          setFieldValues((prev) => ({ ...prev, [fname]: next }));
          if (validationErr) setValidationErr("");
        }}
      />

      <input
        type="text"
        data-testid={`human-form-note-${ask.id}`}
        disabled={busy}
        placeholder={t("tasks.detail.feedbackPlaceholder")}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        className="w-full rounded-lg border border-line bg-input px-2.5 py-1.5 text-xs text-fg placeholder:text-fg-faint focus:outline-none focus:border-warning-line disabled:opacity-50"
      />

      <div className="flex flex-wrap items-center gap-1.5">
        {emitTargets.map((emitType, idx) => {
          const isFinish = emitType === "finish";
          const isPrimary = idx === 0 && !isFinish;
          const btnClass = isPrimary
            ? "bg-success-solid hover:opacity-90 text-accent-fg"
            : isFinish
              ? "border border-line bg-surface hover:bg-hover text-fg-secondary"
              : "border border-accent-line bg-accent-subtle hover:opacity-90 text-accent-text";
          return (
            <button
              key={emitType}
              type="button"
              data-testid={`human-form-submit-${emitType}`}
              disabled={busy}
              onClick={() => handleBranchSubmit(emitType)}
              className={`h-7 inline-flex items-center gap-1 rounded-md px-2.5 text-xs font-medium disabled:opacity-50 transition ${btnClass}`}
            >
              {isFinish ? (
                <CheckCircle2 className="h-3 w-3 shrink-0" />
              ) : (
                <ArrowRight className="h-3 w-3 shrink-0" />
              )}
              <span>
                {isFinish
                  ? t("tasks.humanForm.submitFinish")
                  : t("tasks.humanForm.submitBranch", { target: emitType })}
              </span>
            </button>
          );
        })}

        <button
          type="button"
          data-testid={`human-form-cancel-${ask.id}`}
          disabled={busy}
          onClick={handleCancel}
          className="h-7 inline-flex items-center gap-1 rounded-md border border-danger-line bg-danger-subtle hover:opacity-90 px-2.5 text-xs font-medium text-danger disabled:opacity-50 transition"
        >
          <XCircle className="h-3 w-3 shrink-0" />
          <span>{t("common.cancel")}</span>
        </button>

        {parsed.botName && (
          <span className="ml-auto hidden sm:inline-flex items-center gap-1 text-[10.5px] text-fg-muted">
            <User className="h-3 w-3" />
            <span>{parsed.botName}</span>
          </span>
        )}
      </div>
    </div>
  );
}
