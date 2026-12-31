import React from "react";
import {
  Check,
  Code2,
  LayoutList,
  RotateCcw,
  Sparkles,
  Type,
} from "lucide-react";
import {
  CODE_FONT_SIZES,
  DEFAULT_APPEARANCE_DISPLAY_PREFERENCE,
  REDUCED_MOTION_MODES,
  UI_DENSITIES,
  UI_FONT_SIZES,
  useTheme,
  type CodeFontSize,
  type ReducedMotionMode,
  type UiDensity,
  type UiFontSize,
} from "../../theme/index.js";
import { useTranslation, type MessageKey } from "../../i18n/index.js";

const UI_FONT_SIZE_LABELS: Record<UiFontSize, MessageKey> = {
  13: "appearance.display.uiSize.13",
  14: "appearance.display.uiSize.14",
  15: "appearance.display.uiSize.15",
  16: "appearance.display.uiSize.16",
};

export function handleRadioGroupKeyDown(
  e: React.KeyboardEvent<HTMLDivElement>,
  count: number,
  currentIndex: number,
  onSelectIndex: (index: number) => void
): void {
  if (count <= 1) return;
  let nextIndex: number | null = null;
  if (e.key === "ArrowRight" || e.key === "ArrowDown") {
    nextIndex = (currentIndex + 1) % count;
  } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
    nextIndex = (currentIndex - 1 + count) % count;
  } else if (e.key === "Home") {
    nextIndex = 0;
  } else if (e.key === "End") {
    nextIndex = count - 1;
  }
  if (nextIndex === null) return;
  e.preventDefault();
  onSelectIndex(nextIndex);
  const radios = e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  radios[nextIndex]?.focus();
}

interface BinaryOptionCardProps<T extends string> {
  icon: React.ReactNode;
  title: string;
  description: string;
  ariaLabel: string;
  groupTestId: string;
  optionTestIdPrefix: string;
  options: readonly { value: T; label: string; description: string }[];
  selectedValue: T;
  onSelect: (value: T) => void;
}

function BinaryOptionCardGroup<T extends string>({
  icon,
  title,
  description,
  ariaLabel,
  groupTestId,
  optionTestIdPrefix,
  options,
  selectedValue,
  onSelect,
}: BinaryOptionCardProps<T>) {
  const activeIdx = Math.max(
    0,
    options.findIndex((o) => o.value === selectedValue)
  );
  return (
    <div className="space-y-2">
      <div>
        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
          {icon}
          <span>{title}</span>
        </div>
        <p className="text-[11px] text-fg-muted mt-0.5">{description}</p>
      </div>
      <div
        data-testid={groupTestId}
        role="radiogroup"
        aria-label={ariaLabel}
        onKeyDown={(e) =>
          handleRadioGroupKeyDown(e, options.length, activeIdx, (idx) => {
            const opt = options[idx];
            if (opt) onSelect(opt.value);
          })
        }
        className="grid grid-cols-1 sm:grid-cols-2 gap-2"
      >
        {options.map((opt, idx) => {
          const selected = opt.value === selectedValue;
          return (
            <button
              key={opt.value}
              type="button"
              role="radio"
              aria-checked={selected}
              tabIndex={idx === activeIdx ? 0 : -1}
              data-testid={`${optionTestIdPrefix}-${opt.value}`}
              onClick={() => onSelect(opt.value)}
              className={`rounded-xl border p-3 text-left transition ${
                selected
                  ? "border-accent-line bg-accent-subtle text-fg"
                  : "border-line-subtle bg-surface-subtle text-fg-secondary hover:border-line hover:bg-hover"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold">{opt.label}</span>
                {selected && (
                  <Check className="h-3.5 w-3.5 text-accent-text shrink-0" aria-hidden="true" />
                )}
              </div>
              <p className="text-[11px] text-fg-muted mt-1 leading-snug">{opt.description}</p>
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function AppearanceDisplayControls() {
  const { t } = useTranslation();
  const {
    displayPreference,
    setUiFontSize,
    setCodeFontSize,
    setDensity,
    setReducedMotion,
    resetDisplayPreferences,
  } = useTheme();

  const isDefault =
    displayPreference.uiFontSize === DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.uiFontSize &&
    displayPreference.codeFontSize === DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.codeFontSize &&
    displayPreference.density === DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.density &&
    displayPreference.reducedMotion === DEFAULT_APPEARANCE_DISPLAY_PREFERENCE.reducedMotion;

  const uiIdx = Math.max(0, UI_FONT_SIZES.indexOf(displayPreference.uiFontSize));
  const codeIdx = Math.max(0, CODE_FONT_SIZES.indexOf(displayPreference.codeFontSize));

  const densityLabel =
    displayPreference.density === "compact"
      ? t("appearance.display.density.compact")
      : t("appearance.display.density.comfortable");

  const densityOptions = UI_DENSITIES.map((value: UiDensity) => ({
    value,
    label:
      value === "compact"
        ? t("appearance.display.density.compact")
        : t("appearance.display.density.comfortable"),
    description:
      value === "compact"
        ? t("appearance.display.density.compactDesc")
        : t("appearance.display.density.comfortableDesc"),
  }));

  const motionOptions = REDUCED_MOTION_MODES.map((value: ReducedMotionMode) => ({
    value,
    label:
      value === "reduce"
        ? t("appearance.display.motion.reduce")
        : t("appearance.display.motion.system"),
    description:
      value === "reduce"
        ? t("appearance.display.motion.reduceDesc")
        : t("appearance.display.motion.systemDesc"),
  }));

  return (
    <div
      data-testid="appearance-display-controls"
      className="space-y-4 pt-4 border-t border-line-subtle"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Type className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("appearance.display.heading")}</span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            {t("appearance.display.description")}
          </p>
        </div>

        <button
          type="button"
          data-testid="appearance-display-reset-btn"
          disabled={isDefault}
          onClick={resetDisplayPreferences}
          className="h-7 px-2.5 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface-subtle hover:bg-hover disabled:opacity-40 text-[11px] font-medium text-fg-secondary transition shrink-0"
        >
          <RotateCcw className="h-3 w-3 shrink-0" />
          <span>{t("appearance.display.resetBtn")}</span>
        </button>
      </div>

      {/* Live Preview Strip */}
      <div
        data-testid="appearance-live-preview"
        data-preview-density={displayPreference.density}
        className="rounded-xl border border-line-subtle bg-canvas overflow-hidden"
      >
        <div className="flex items-center justify-between gap-2 border-b border-line-subtle bg-surface-subtle px-3 py-1.5">
          <span className="text-[10.5px] font-semibold uppercase tracking-wider text-fg-muted">
            {t("appearance.display.previewHeading")}
          </span>
          <span className="text-[10.5px] font-mono text-fg-muted tabular-nums">
            {t("appearance.display.previewMeta", {
              ui: displayPreference.uiFontSize,
              code: displayPreference.codeFontSize,
              density: densityLabel,
            })}
          </span>
        </div>
        <div
          className="flex flex-col"
          style={{
            gap: displayPreference.density === "compact" ? "0.4375rem" : "0.75rem",
            padding:
              displayPreference.density === "compact" ? "0.5rem 0.75rem" : "0.75rem 0.875rem",
          }}
        >
          <p
            data-testid="appearance-live-preview-text"
            className="text-fg-secondary leading-relaxed"
            style={{ fontSize: `${displayPreference.uiFontSize}px` }}
          >
            {t("appearance.display.previewMessage")}
          </p>
          <pre
            data-testid="appearance-live-preview-code"
            className="rounded-lg border border-line-subtle bg-code text-code-fg font-mono overflow-x-auto px-2.5 py-1.5 leading-snug"
            style={{ fontSize: `${displayPreference.codeFontSize}px` }}
          >
            <code>{t("appearance.display.previewCode")}</code>
          </pre>
        </div>
      </div>

      {/* UI Font Size */}
      <div className="space-y-2">
        <div>
          <div className="text-xs font-semibold text-fg">
            {t("appearance.display.uiFontSizeLabel")}
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            {t("appearance.display.uiFontSizeDesc")}
          </p>
        </div>
        <div
          data-testid="ui-font-size-selector"
          role="radiogroup"
          aria-label={t("appearance.display.uiFontSizeAria")}
          onKeyDown={(e) =>
            handleRadioGroupKeyDown(e, UI_FONT_SIZES.length, uiIdx, (idx) => {
              const size: UiFontSize | undefined = UI_FONT_SIZES[idx];
              if (size !== undefined) setUiFontSize(size);
            })
          }
          className="grid grid-cols-2 sm:grid-cols-4 gap-2"
        >
          {UI_FONT_SIZES.map((size, idx) => {
            const selected = displayPreference.uiFontSize === size;
            return (
              <button
                key={size}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={idx === uiIdx ? 0 : -1}
                data-testid={`ui-font-size-option-${size}`}
                onClick={() => setUiFontSize(size)}
                className={`rounded-xl border px-3 py-2 text-left transition ${
                  selected
                    ? "border-accent-line bg-accent-subtle text-fg"
                    : "border-line-subtle bg-surface-subtle text-fg-secondary hover:border-line hover:bg-hover"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-semibold">{t(UI_FONT_SIZE_LABELS[size])}</span>
                  {selected && (
                    <Check className="h-3 w-3 text-accent-text shrink-0" aria-hidden="true" />
                  )}
                </div>
                <span className="block text-[11px] font-mono text-fg-muted mt-0.5 tabular-nums">
                  {size}px
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Code Font Size */}
      <div className="space-y-2">
        <div>
          <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-fg">
            <Code2 className="h-3.5 w-3.5 text-accent-text shrink-0" />
            <span>{t("appearance.display.codeFontSizeLabel")}</span>
          </div>
          <p className="text-[11px] text-fg-muted mt-0.5">
            {t("appearance.display.codeFontSizeDesc")}
          </p>
        </div>
        <div
          data-testid="code-font-size-selector"
          role="radiogroup"
          aria-label={t("appearance.display.codeFontSizeAria")}
          onKeyDown={(e) =>
            handleRadioGroupKeyDown(e, CODE_FONT_SIZES.length, codeIdx, (idx) => {
              const size: CodeFontSize | undefined = CODE_FONT_SIZES[idx];
              if (size !== undefined) setCodeFontSize(size);
            })
          }
          className="grid grid-cols-2 sm:grid-cols-4 gap-2"
        >
          {CODE_FONT_SIZES.map((size, idx) => {
            const selected = displayPreference.codeFontSize === size;
            return (
              <button
                key={size}
                type="button"
                role="radio"
                aria-checked={selected}
                tabIndex={idx === codeIdx ? 0 : -1}
                data-testid={`code-font-size-option-${size}`}
                onClick={() => setCodeFontSize(size)}
                className={`rounded-xl border px-3 py-2 text-left transition ${
                  selected
                    ? "border-accent-line bg-accent-subtle text-fg"
                    : "border-line-subtle bg-surface-subtle text-fg-secondary hover:border-line hover:bg-hover"
                }`}
              >
                <div className="flex items-center justify-between gap-1">
                  <span className="text-xs font-mono font-semibold tabular-nums">{size}px</span>
                  {selected && (
                    <Check className="h-3 w-3 text-accent-text shrink-0" aria-hidden="true" />
                  )}
                </div>
              </button>
            );
          })}
        </div>
      </div>

      <BinaryOptionCardGroup
        icon={<LayoutList className="h-3.5 w-3.5 text-accent-text shrink-0" />}
        title={t("appearance.display.densityLabel")}
        description={t("appearance.display.densityDesc")}
        ariaLabel={t("appearance.display.densityAria")}
        groupTestId="density-selector"
        optionTestIdPrefix="density-option"
        options={densityOptions}
        selectedValue={displayPreference.density}
        onSelect={setDensity}
      />

      <BinaryOptionCardGroup
        icon={<Sparkles className="h-3.5 w-3.5 text-accent-text shrink-0" />}
        title={t("appearance.display.motionLabel")}
        description={t("appearance.display.motionDesc")}
        ariaLabel={t("appearance.display.motionAria")}
        groupTestId="reduced-motion-selector"
        optionTestIdPrefix="reduced-motion-option"
        options={motionOptions}
        selectedValue={displayPreference.reducedMotion}
        onSelect={setReducedMotion}
      />
    </div>
  );
}
