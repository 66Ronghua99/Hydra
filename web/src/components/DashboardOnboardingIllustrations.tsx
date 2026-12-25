import React from "react";
import { useTranslation } from "../i18n/index.js";

/**
 * Pure static React JSX SVG illustrations for the 4-page Dashboard Onboarding Guide.
 *
 * Security & theme invariants ([G-WEB-3]):
 * - Zero `dangerouslySetInnerHTML`, zero external image URLs (strict `img-src 'self' data:` CSP).
 * - Colors reference semantic CSS custom properties from `themes.css` / `theme-tokens.css`
 *   exclusively so dark and light themes adapt cleanly with crisp contrast.
 */

export function WorkbenchSessionIllustration() {
  const { t } = useTranslation();

  return (
    <svg
      viewBox="0 0 600 220"
      role="img"
      aria-label={t("guide.page1.title")}
      data-testid="guide-svg-page-1"
      className="w-full h-auto block select-none"
    >
      {/* Window Frame */}
      <rect
        x="10"
        y="10"
        width="580"
        height="200"
        rx="12"
        fill="var(--bg-surface)"
        stroke="var(--border-default)"
        strokeWidth="1.2"
      />

      {/* Top Global Header Bar */}
      <path
        d="M10 22 Q10 10 22 10 L578 10 Q590 10 590 22 L590 46 L10 46 Z"
        fill="var(--bg-surface-subtle)"
      />
      <line x1="10" y1="46" x2="590" y2="46" stroke="var(--border-subtle)" strokeWidth="1" />

      {/* Brand Dot + Name */}
      <circle cx="28" cy="28" r="4" fill="var(--status-success-solid)" />
      <text
        x="38"
        y="32"
        fill="var(--text-primary)"
        fontSize="11"
        fontWeight="600"
        fontFamily="inherit"
      >
        Hydra
      </text>

      {/* Machine Selector Pill */}
      <rect
        x="86"
        y="18"
        width="138"
        height="20"
        rx="6"
        fill="var(--bg-surface)"
        stroke="var(--accent-border)"
        strokeWidth="1.2"
      />
      <circle cx="98" cy="28" r="3" fill="var(--status-success-solid)" />
      <text
        x="106"
        y="31.5"
        fill="var(--text-primary)"
        fontSize="9.5"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.header")}
      </text>

      {/* + New Session Pill */}
      <rect
        x="372"
        y="18"
        width="104"
        height="20"
        rx="6"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1.2"
      />
      <text
        x="424"
        y="31.5"
        textAnchor="middle"
        fill="var(--accent-text)"
        fontSize="9.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.newSession")}
      </text>

      {/* Vault Unlock Pill */}
      <rect
        x="484"
        y="18"
        width="94"
        height="20"
        rx="6"
        fill="var(--status-warning-bg)"
        stroke="var(--status-warning-border)"
        strokeWidth="1"
      />
      <text
        x="531"
        y="31.5"
        textAnchor="middle"
        fill="var(--status-warning-fg)"
        fontSize="9.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.vault")}
      </text>

      {/* Callout Badge 1 */}
      <circle cx="362" cy="28" r="9" fill="var(--accent-bg)" />
      <text
        x="362"
        y="31.5"
        textAnchor="middle"
        fill="var(--accent-fg)"
        fontSize="10"
        fontWeight="700"
        fontFamily="inherit"
      >
        1
      </text>

      {/* Zone 2: Left Project & Session Sidebar */}
      <rect x="11" y="47" width="166" height="162" fill="var(--bg-surface-subtle)" />
      <line x1="177" y1="46" x2="177" y2="210" stroke="var(--border-subtle)" strokeWidth="1" />

      <circle cx="28" cy="64" r="9" fill="var(--accent-bg)" />
      <text
        x="28"
        y="67.5"
        textAnchor="middle"
        fill="var(--accent-fg)"
        fontSize="10"
        fontWeight="700"
        fontFamily="inherit"
      >
        2
      </text>
      <text
        x="43"
        y="67.5"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.sidebarTitle")}
      </text>

      {/* Project A expanded */}
      <rect
        x="20"
        y="80"
        width="146"
        height="52"
        rx="8"
        fill="var(--bg-surface)"
        stroke="var(--border-default)"
        strokeWidth="1"
      />
      <text
        x="30"
        y="96"
        fill="var(--text-primary)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.projectA")}
      </text>
      <rect
        x="28"
        y="104"
        width="130"
        height="20"
        rx="5"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1"
      />
      <circle cx="38" cy="114" r="3" fill="var(--status-success-solid)" />
      <text x="46" y="117.5" fill="var(--text-primary)" fontSize="9" fontFamily="inherit">
        agy · feat/auth
      </text>

      {/* Project B collapsed */}
      <rect
        x="20"
        y="142"
        width="146"
        height="28"
        rx="8"
        fill="var(--bg-surface)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <text
        x="30"
        y="160"
        fill="var(--text-muted)"
        fontSize="10"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.projectB")}
      </text>

      {/* Zone 3: Main Chat Stream & Control Strip */}
      <circle cx="198" cy="64" r="9" fill="var(--accent-bg)" />
      <text
        x="198"
        y="67.5"
        textAnchor="middle"
        fill="var(--accent-fg)"
        fontSize="10"
        fontWeight="700"
        fontFamily="inherit"
      >
        3
      </text>
      <text
        x="213"
        y="67.5"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.chatTitle")}
      </text>

      {/* Chat Bubbles */}
      <rect
        x="298"
        y="78"
        width="274"
        height="26"
        rx="8"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1"
      />
      <rect x="310" y="88" width="180" height="6" rx="3" fill="var(--accent-text)" opacity="0.65" />

      <rect
        x="192"
        y="112"
        width="310"
        height="34"
        rx="8"
        fill="var(--bg-elevated)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <rect x="204" y="122" width="248" height="5" rx="2.5" fill="var(--text-muted)" opacity="0.55" />
      <rect x="204" y="133" width="176" height="5" rx="2.5" fill="var(--text-muted)" opacity="0.38" />

      {/* Composer + Controls Bar */}
      <rect
        x="192"
        y="156"
        width="380"
        height="42"
        rx="9"
        fill="var(--bg-input)"
        stroke="var(--border-default)"
        strokeWidth="1.2"
      />
      <rect x="204" y="164" width="110" height="5" rx="2.5" fill="var(--text-faint)" opacity="0.5" />
      <rect
        x="202"
        y="175"
        width="312"
        height="17"
        rx="5"
        fill="var(--bg-surface-subtle)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <text
        x="210"
        y="186.5"
        fill="var(--text-secondary)"
        fontSize="8.8"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page1.svg.controls")}
      </text>
      <rect x="524" y="173" width="40" height="19" rx="6" fill="var(--accent-bg)" />
      <path d="M540 182.5 L548 182.5 M545 179.5 L548 182.5 L545 185.5" stroke="var(--accent-fg)" strokeWidth="1.6" fill="none" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function SettingsHubIllustration() {
  const { t } = useTranslation();

  return (
    <svg
      viewBox="0 0 600 220"
      role="img"
      aria-label={t("guide.page2.title")}
      data-testid="guide-svg-page-2"
      className="w-full h-auto block select-none"
    >
      {/* Modal Shell */}
      <rect
        x="10"
        y="10"
        width="580"
        height="200"
        rx="12"
        fill="var(--bg-surface)"
        stroke="var(--border-default)"
        strokeWidth="1.2"
      />

      {/* Left Settings Nav */}
      <path
        d="M22 10 L176 10 L176 210 L22 210 Q10 210 10 198 L10 22 Q10 10 22 10 Z"
        fill="var(--bg-surface-subtle)"
      />
      <line x1="176" y1="10" x2="176" y2="210" stroke="var(--border-subtle)" strokeWidth="1" />

      <text
        x="26"
        y="34"
        fill="var(--text-primary)"
        fontSize="11.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.navTitle")}
      </text>

      {/* Active Nav Item: Machine & Skills */}
      <rect
        x="20"
        y="48"
        width="144"
        height="30"
        rx="8"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1.2"
      />
      <text
        x="32"
        y="66.5"
        fill="var(--text-primary)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.navSkills")}
      </text>
      <circle cx="152" cy="63" r="4" fill="var(--status-warning-solid)" />

      {/* Nav Item: Accounts */}
      <rect
        x="20"
        y="86"
        width="144"
        height="28"
        rx="8"
        fill="var(--bg-surface)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <text
        x="32"
        y="103.5"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.navAccounts")}
      </text>

      {/* Nav Item: System Updates */}
      <rect
        x="20"
        y="122"
        width="144"
        height="28"
        rx="8"
        fill="var(--bg-surface)"
        stroke="var(--border-subtle)"
        strokeWidth="1"
      />
      <text
        x="32"
        y="139.5"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.navUpdates")}
      </text>
      <circle cx="152" cy="136" r="4" fill="var(--status-warning-solid)" />

      {/* Legend Pill for Amber Dot */}
      <rect
        x="20"
        y="168"
        width="144"
        height="26"
        rx="7"
        fill="var(--status-warning-bg)"
        stroke="var(--status-warning-border)"
        strokeWidth="1"
      />
      <circle cx="33" cy="181" r="3.5" fill="var(--status-warning-solid)" />
      <text
        x="43"
        y="184.5"
        fill="var(--status-warning-fg)"
        fontSize="9.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.syncBadge")}
      </text>

      {/* Right Main Highlight Card: Skills Sync */}
      <rect
        x="194"
        y="24"
        width="378"
        height="96"
        rx="10"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1.4"
      />
      <circle cx="216" cy="46" r="10" fill="var(--accent-bg)" />
      <text
        x="216"
        y="50"
        textAnchor="middle"
        fill="var(--accent-fg)"
        fontSize="11"
        fontWeight="700"
        fontFamily="inherit"
      >
        ★
      </text>
      <text
        x="234"
        y="49"
        fill="var(--text-primary)"
        fontSize="12"
        fontWeight="700"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.skillsHeader")}
      </text>
      <text
        x="208"
        y="71"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="500"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.skillsHint")}
      </text>

      {/* CLI badges inside Skills Card */}
      <rect x="208" y="84" width="48" height="20" rx="5" fill="var(--bg-surface)" stroke="var(--border-default)" />
      <text x="232" y="97.5" textAnchor="middle" fill="var(--text-secondary)" fontSize="9.5" fontFamily="inherit">
        agy
      </text>
      <rect x="262" y="84" width="54" height="20" rx="5" fill="var(--bg-surface)" stroke="var(--border-default)" />
      <text x="289" y="97.5" textAnchor="middle" fill="var(--text-secondary)" fontSize="9.5" fontFamily="inherit">
        codex
      </text>
      <rect x="322" y="84" width="48" height="20" rx="5" fill="var(--bg-surface)" stroke="var(--border-default)" />
      <text x="346" y="97.5" textAnchor="middle" fill="var(--text-secondary)" fontSize="9.5" fontFamily="inherit">
        omp
      </text>

      {/* Sync Button */}
      <rect x="468" y="80" width="90" height="26" rx="7" fill="var(--accent-bg)" />
      <text
        x="513"
        y="96.5"
        textAnchor="middle"
        fill="var(--accent-fg)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page2.svg.syncAction")}
      </text>

      {/* Bottom 3 Secondary Feature Cards */}
      <rect
        x="194"
        y="134"
        width="118"
        height="62"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--border-default)"
        strokeWidth="1"
      />
      <circle cx="212" cy="153" r="5" fill="var(--status-info-solid)" />
      <text x="204" y="179" fill="var(--text-primary)" fontSize="9.8" fontWeight="600" fontFamily="inherit">
        {t("guide.page2.svg.cardAccounts")}
      </text>

      <rect
        x="324"
        y="134"
        width="118"
        height="62"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--border-default)"
        strokeWidth="1"
      />
      <circle cx="342" cy="153" r="5" fill="var(--status-success-solid)" />
      <text x="334" y="179" fill="var(--text-primary)" fontSize="9.8" fontWeight="600" fontFamily="inherit">
        {t("guide.page2.svg.cardMode")}
      </text>

      <rect
        x="454"
        y="134"
        width="118"
        height="62"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--border-default)"
        strokeWidth="1"
      />
      <circle cx="472" cy="153" r="5" fill="var(--status-warning-solid)" />
      <text x="464" y="179" fill="var(--text-primary)" fontSize="9.8" fontWeight="600" fontFamily="inherit">
        {t("guide.page2.svg.cardUpdates")}
      </text>
    </svg>
  );
}

export function CoworkersWorkroomIllustration() {
  const { t } = useTranslation();

  return (
    <svg
      viewBox="0 0 600 220"
      role="img"
      aria-label={t("guide.page3.title")}
      data-testid="guide-svg-page-3"
      className="w-full h-auto block select-none"
    >
      {/* Room Frame */}
      <rect
        x="10"
        y="10"
        width="580"
        height="200"
        rx="12"
        fill="var(--bg-surface)"
        stroke="var(--border-default)"
        strokeWidth="1.2"
      />

      {/* Room Header */}
      <path
        d="M10 22 Q10 10 22 10 L578 10 Q590 10 590 22 L590 46 L10 46 Z"
        fill="var(--bg-surface-subtle)"
      />
      <line x1="10" y1="46" x2="590" y2="46" stroke="var(--border-subtle)" strokeWidth="1" />
      <text
        x="26"
        y="32"
        fill="var(--text-primary)"
        fontSize="11.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page3.svg.roomTitle")}
      </text>
      <rect
        x="456"
        y="17"
        width="118"
        height="22"
        rx="6"
        fill="var(--status-info-bg)"
        stroke="var(--status-info-border)"
        strokeWidth="1"
      />
      <text
        x="515"
        y="31.5"
        textAnchor="middle"
        fill="var(--status-info-fg)"
        fontSize="9.5"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page3.svg.mount")}
      </text>

      {/* Role Cards Row */}
      {/* @pm */}
      <rect
        x="26"
        y="62"
        width="126"
        height="48"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--accent-border)"
        strokeWidth="1.2"
      />
      <circle cx="44" cy="80" r="6" fill="var(--accent-bg)" />
      <text x="56" y="84" fill="var(--text-primary)" fontSize="10.5" fontWeight="600" fontFamily="inherit">
        {t("guide.page3.svg.rolePm")}
      </text>
      <rect x="38" y="94" width="96" height="5" rx="2.5" fill="var(--text-muted)" opacity="0.45" />

      {/* Arrow 1 -> 2 */}
      <line x1="154" y1="86" x2="180" y2="86" stroke="var(--accent-bg)" strokeWidth="1.8" strokeDasharray="3 2" />
      <polygon points="180,82 187,86 180,90" fill="var(--accent-bg)" />

      {/* @dev */}
      <rect
        x="189"
        y="62"
        width="126"
        height="48"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--status-info-border)"
        strokeWidth="1.2"
      />
      <circle cx="207" cy="80" r="6" fill="var(--status-info-solid)" />
      <text x="219" y="84" fill="var(--text-primary)" fontSize="10.5" fontWeight="600" fontFamily="inherit">
        {t("guide.page3.svg.roleDev")}
      </text>
      <rect x="201" y="94" width="96" height="5" rx="2.5" fill="var(--text-muted)" opacity="0.45" />

      {/* Arrow 2 -> 3 */}
      <line x1="317" y1="86" x2="343" y2="86" stroke="var(--status-info-solid)" strokeWidth="1.8" strokeDasharray="3 2" />
      <polygon points="343,82 350,86 343,90" fill="var(--status-info-solid)" />

      {/* @qa */}
      <rect
        x="352"
        y="62"
        width="126"
        height="48"
        rx="9"
        fill="var(--bg-elevated)"
        stroke="var(--status-success-border)"
        strokeWidth="1.2"
      />
      <circle cx="370" cy="80" r="6" fill="var(--status-success-solid)" />
      <text x="382" y="84" fill="var(--text-primary)" fontSize="10.5" fontWeight="600" fontFamily="inherit">
        {t("guide.page3.svg.roleQa")}
      </text>
      <rect x="364" y="94" width="96" height="5" rx="2.5" fill="var(--text-muted)" opacity="0.45" />

      {/* Shared Mention Pill + Needs You Checkpoint */}
      <rect
        x="26"
        y="122"
        width="250"
        height="34"
        rx="8"
        fill="var(--bg-surface-subtle)"
        stroke="var(--border-default)"
        strokeWidth="1"
      />
      <text
        x="151"
        y="143"
        textAnchor="middle"
        fill="var(--text-secondary)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page3.svg.mention")}
      </text>

      <rect
        x="292"
        y="122"
        width="282"
        height="34"
        rx="8"
        fill="var(--status-warning-bg)"
        stroke="var(--status-warning-border)"
        strokeWidth="1.2"
      />
      <circle cx="310" cy="139" r="5" fill="var(--status-warning-solid)" />
      <text
        x="324"
        y="143"
        fill="var(--status-warning-fg)"
        fontSize="10.5"
        fontWeight="700"
        fontFamily="inherit"
      >
        {t("guide.page3.svg.needsYou")}
      </text>

      {/* Bottom Recruit Bar */}
      <rect
        x="26"
        y="168"
        width="548"
        height="28"
        rx="8"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1"
      />
      <text
        x="300"
        y="185.5"
        textAnchor="middle"
        fill="var(--accent-text)"
        fontSize="10"
        fontWeight="600"
        fontFamily="inherit"
      >
        {t("guide.page3.svg.recruitBar")}
      </text>
    </svg>
  );
}

export function WorkflowsAiNativeIllustration() {
  const { t } = useTranslation();

  return (
    <svg
      viewBox="0 0 600 220"
      role="img"
      aria-label={t("guide.page4.title")}
      data-testid="guide-svg-page-4"
      className="w-full h-auto block select-none"
    >
      {/* Left Side: Dimmed / Crossed-out Manual Way */}
      <rect
        x="10"
        y="12"
        width="196"
        height="196"
        rx="12"
        fill="var(--bg-surface-subtle)"
        stroke="var(--border-default)"
        strokeDasharray="5 4"
        strokeWidth="1.2"
      />
      <rect
        x="24"
        y="24"
        width="168"
        height="24"
        rx="6"
        fill="var(--status-danger-bg)"
        stroke="var(--status-danger-border)"
        strokeWidth="1"
      />
      <text
        x="108"
        y="39.5"
        textAnchor="middle"
        fill="var(--status-danger-fg)"
        fontSize="10"
        fontWeight="700"
        fontFamily="inherit"
      >
        ✕ {t("guide.page4.svg.oldBadge")}
      </text>

      {/* 3 Dimmed Crossed Items */}
      {[
        { y: 64, label: t("guide.page4.svg.oldLine1") },
        { y: 108, label: t("guide.page4.svg.oldLine2") },
        { y: 152, label: t("guide.page4.svg.oldLine3") },
      ].map((item) => (
        <g key={item.y} opacity="0.72">
          <rect
            x="24"
            y={item.y}
            width="168"
            height="32"
            rx="7"
            fill="var(--bg-surface)"
            stroke="var(--border-subtle)"
            strokeWidth="1"
          />
          <text
            x="108"
            y={item.y + 19.5}
            textAnchor="middle"
            fill="var(--text-muted)"
            fontSize="10"
            fontFamily="inherit"
            textDecoration="line-through"
          >
            {item.label}
          </text>
        </g>
      ))}

      {/* Right Side: Highlighted Hydra AI-Native Way */}
      <rect
        x="222"
        y="12"
        width="368"
        height="196"
        rx="12"
        fill="var(--bg-surface)"
        stroke="var(--accent-border)"
        strokeWidth="1.6"
      />
      <rect
        x="238"
        y="24"
        width="190"
        height="24"
        rx="6"
        fill="var(--status-success-bg)"
        stroke="var(--status-success-border)"
        strokeWidth="1"
      />
      <text
        x="333"
        y="39.5"
        textAnchor="middle"
        fill="var(--status-success-fg)"
        fontSize="10"
        fontWeight="700"
        fontFamily="inherit"
      >
        ✓ {t("guide.page4.svg.newBadge")}
      </text>

      {/* Step 1 Box: Project Chat */}
      <rect
        x="238"
        y="62"
        width="336"
        height="36"
        rx="8"
        fill="var(--accent-subtle)"
        stroke="var(--accent-border)"
        strokeWidth="1.2"
      />
      <circle cx="256" cy="80" r="9" fill="var(--accent-bg)" />
      <text x="256" y="83.5" textAnchor="middle" fill="var(--accent-fg)" fontSize="10" fontWeight="700" fontFamily="inherit">
        1
      </text>
      <text x="274" y="77" fill="var(--text-primary)" fontSize="10.5" fontWeight="700" fontFamily="inherit">
        {t("guide.page4.svg.newStep1")}
      </text>
      <text x="274" y="91" fill="var(--accent-text)" fontSize="9.2" fontFamily="inherit">
        {t("guide.page4.svg.newStep1Sub")}
      </text>

      {/* Down Arrow 1 -> 2 */}
      <line x1="406" y1="98" x2="406" y2="108" stroke="var(--accent-bg)" strokeWidth="1.8" />
      <polygon points="402,107 406,113 410,107" fill="var(--accent-bg)" />

      {/* Step 2 Box: AI + Skills */}
      <rect
        x="238"
        y="113"
        width="336"
        height="36"
        rx="8"
        fill="var(--bg-elevated)"
        stroke="var(--status-info-border)"
        strokeWidth="1.2"
      />
      <circle cx="256" cy="131" r="9" fill="var(--status-info-solid)" />
      <text x="256" y="134.5" textAnchor="middle" fill="var(--accent-fg)" fontSize="10" fontWeight="700" fontFamily="inherit">
        2
      </text>
      <text x="274" y="128" fill="var(--text-primary)" fontSize="10.5" fontWeight="700" fontFamily="inherit">
        {t("guide.page4.svg.newStep2")}
      </text>
      <text x="274" y="142" fill="var(--text-secondary)" fontSize="9.2" fontFamily="inherit">
        {t("guide.page4.svg.newStep2Sub")}
      </text>

      {/* Down Arrow 2 -> 3 */}
      <line x1="406" y1="149" x2="406" y2="159" stroke="var(--status-success-solid)" strokeWidth="1.8" />
      <polygon points="402,158 406,164 410,158" fill="var(--status-success-solid)" />

      {/* Step 3 Box: Workflows Board */}
      <rect
        x="238"
        y="164"
        width="336"
        height="34"
        rx="8"
        fill="var(--status-success-bg)"
        stroke="var(--status-success-border)"
        strokeWidth="1.2"
      />
      <circle cx="256" cy="181" r="9" fill="var(--status-success-solid)" />
      <text x="256" y="184.5" textAnchor="middle" fill="var(--accent-fg)" fontSize="10" fontWeight="700" fontFamily="inherit">
        3
      </text>
      <text x="274" y="178" fill="var(--text-primary)" fontSize="10.5" fontWeight="700" fontFamily="inherit">
        {t("guide.page4.svg.newStep3")}
      </text>
      <text x="274" y="191.5" fill="var(--status-success-fg)" fontSize="9.2" fontWeight="500" fontFamily="inherit">
        {t("guide.page4.svg.newStep3Sub")}
      </text>
    </svg>
  );
}
