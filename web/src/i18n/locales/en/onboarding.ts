export const EN_ONBOARDING = {
  "guide.headerButton": "Quick Start Guide",
  "guide.headerButtonAria": "Open Hydra Quick Start Guide",
  "guide.title": "Welcome to Hydra Dashboard",
  "guide.subtitle": "4 quick visual guides to get the most out of your remote AI workbench.",
  "guide.closeAria": "Close guide",
  "guide.navAria": "Guide chapters",
  "guide.stepProgress": "Step {{current}} of {{total}}",
  "guide.skip": "Skip",
  "guide.prev": "Back",
  "guide.next": "Next",
  "guide.finish": "Start Using Hydra",
  "guide.keyboardHint": "Esc to close · ← → to navigate",
  "guide.machineOfflineHint": "Connect an online machine first to start a new session.",

  // Page 1: Workbench & Sessions
  "guide.page1.shortTitle": "Sessions",
  "guide.page1.badge": "01 · Workbench",
  "guide.page1.title": "Workbench Layout & Starting a New Chat Session",
  "guide.page1.lead":
    "Hydra organizes every AI conversation by Machine and Project so contexts and file permissions stay cleanly isolated.",
  "guide.page1.point1Title": "Launch a Session in 4 Picks",
  "guide.page1.point1Body":
    "Pick your target Machine, an authorized Project folder, a CLI (agy / codex / omp / kimi-code), then tune Model, Reasoning Effort, 4-tier Permissions (Read-Only < Default < Workspace Write < Full Access), and Plan mode.",
  "guide.page1.point2Title": "Why Machine & Project Layers Matter",
  "guide.page1.point2Body":
    "Each project keeps its own session tree, file viewer, and git diff scope, letting multiple parallel tasks run without stepping on each other.",
  "guide.page1.point3Title": "Unlock Signing Key Before First Write",
  "guide.page1.point3Body":
    "Click the top-bar lock icon and enter your Vault Passphrase once to unlock Ed25519 write signing in this browser.",
  "guide.page1.cta": "Start a New Session",
  "guide.page1.svg.header": "Machine Selector",
  "guide.page1.svg.newSession": "+ New Session",
  "guide.page1.svg.vault": "Vault Key",
  "guide.page1.svg.sidebarTitle": "Projects & Sessions",
  "guide.page1.svg.projectA": "my-app",
  "guide.page1.svg.projectB": "api-core",
  "guide.page1.svg.chatTitle": "Active Chat Stream",
  "guide.page1.svg.controls": "CLI · Model · Reasoning · Permissions · Plan",
  "guide.page1.svg.callout1": "1. Machine & + New",
  "guide.page1.svg.callout2": "2. Project Tree",
  "guide.page1.svg.callout3": "3. Chat & Controls",

  // Page 2: Settings
  "guide.page2.shortTitle": "Settings",
  "guide.page2.badge": "02 · Settings",
  "guide.page2.title": "What's Inside Settings? Skills, Accounts & Updates",
  "guide.page2.lead":
    "Open Settings from the machine selector menu to manage skills, CLI model logins, machine permissions, and OTA updates.",
  "guide.page2.skillsTitle": "Sync Skills First (Most Important)",
  "guide.page2.skillsBody":
    "In Settings → Machine & Skills, click Sync to install Hydra skills into your CLIs. Once synced, chatting AI gains the ability to design and dispatch Hydra Workflows for you automatically.",
  "guide.page2.accountsTitle": "Accounts & Model Logins",
  "guide.page2.accountsBody":
    "View auth status, sign in, and manage model accounts across all enabled coding CLIs from one screen.",
  "guide.page2.machineTitle": "Authorized Folders & Updates",
  "guide.page2.machineBody":
    "Inspect allowed workspace roots, switch Control / Read-Only mode, or run one-click System Updates OTA for Hub and online agents (amber dot = action available).",
  "guide.page2.cta": "Open Settings → Skills",
  "guide.page2.svg.navTitle": "Settings",
  "guide.page2.svg.navSkills": "Machine & Skills",
  "guide.page2.svg.navAccounts": "Accounts",
  "guide.page2.svg.navUpdates": "System Updates",
  "guide.page2.svg.syncBadge": "Sync Needed",
  "guide.page2.svg.skillsHeader": "Hydra Skills Sync",
  "guide.page2.svg.skillsHint": "Enables AI to build Workflows in chat",
  "guide.page2.svg.syncAction": "Sync Now",
  "guide.page2.svg.cardAccounts": "CLI Model Accounts",
  "guide.page2.svg.cardMode": "Control / Read-Only",
  "guide.page2.svg.cardUpdates": "Hub & Agent OTA",

  // Page 3: Co-Workers & Workrooms
  "guide.page3.shortTitle": "Co-Workers",
  "guide.page3.badge": "03 · Teamwork",
  "guide.page3.title": "Co-Workers & Workrooms: Multi-Role AI Teams",
  "guide.page3.lead":
    "Mount a project into a shared Workroom so specialized AI roles collaborate asynchronously and ping you only when decisions matter.",
  "guide.page3.whenTitle": "When to Use a Workroom",
  "guide.page3.whenBody":
    "Ideal for cross-file features, multi-role review & QA handoffs, or long-running background delivery where you supervise key checkpoints via Needs You alerts.",
  "guide.page3.recruitTitle": "Recruit or Create Co-Workers Fast",
  "guide.page3.recruitBody":
    "In the Co-Workers view, describe a role to generate an AI draft in one click, pick a built-in template, or customize SOUL.md, model, and permission boundaries.",
  "guide.page3.cta": "Go to Co-Workers",
  "guide.page3.svg.roomTitle": "Workroom · Shared Board",
  "guide.page3.svg.mount": "Mounted Project",
  "guide.page3.svg.rolePm": "@pm · Spec",
  "guide.page3.svg.roleDev": "@dev · Code",
  "guide.page3.svg.roleQa": "@qa · Verify",
  "guide.page3.svg.mention": "@mention handoffs",
  "guide.page3.svg.needsYou": "Needs You · Approve?",
  "guide.page3.svg.recruitBar": "+ Recruit Co-Worker: AI Draft · Templates · Custom SOUL.md",

  // Page 4: Workflows AI-Native Mindset
  "guide.page4.shortTitle": "Workflows",
  "guide.page4.badge": "04 · AI-Native",
  "guide.page4.title": "Workflows: Pure AI-Native — Don't Wire Them by Hand",
  "guide.page4.lead":
    "Skip hand-writing Bot YAML, task schemas, or wiring DAG edges manually. Tell your project chat AI what you want automated and let Hydra build it.",
  "guide.page4.ruleTitle": "No Manual YAML or Drag-and-Drop Wiring Needed",
  "guide.page4.ruleBody":
    "Just 3 steps: (1) Keep Settings → Skills synced, (2) open a normal Chat Session in your project and describe your automation goal in plain language, (3) let AI create Bots, tasks, and links while you monitor & approve on the Workflows board.",
  "guide.page4.step1": "1. Sync Skills in Settings",
  "guide.page4.step2": "2. Describe Goal in Project Chat",
  "guide.page4.step3": "3. Track & Approve on Workflows Board",
  "guide.page4.cta": "Start a Chat to Build a Workflow",
  "guide.page4.svg.oldBadge": "Avoid Manual Setup",
  "guide.page4.svg.oldLine1": "Hand-write Bot YAML",
  "guide.page4.svg.oldLine2": "Edit Task Schemas",
  "guide.page4.svg.oldLine3": "Manually Wire DAGs",
  "guide.page4.svg.newBadge": "Hydra AI-Native Way",
  "guide.page4.svg.newStep1": "Project Chat Session",
  "guide.page4.svg.newStep1Sub": "\"Automate PR review + QA\"",
  "guide.page4.svg.newStep2": "AI + Synced Skills",
  "guide.page4.svg.newStep2Sub": "Auto-creates Bots & Tasks",
  "guide.page4.svg.newStep3": "Workflows Board",
  "guide.page4.svg.newStep3Sub": "Monitor & Approve",
} as const;
