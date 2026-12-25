export const EN_ONBOARDING = {
  "guide.headerButton": "Interactive Tour",
  "guide.headerButtonAria": "Start Hydra Interactive Tour",
  "guide.closeAria": "Close tour",
  "guide.dotsAria": "Tour steps",
  "guide.stepProgress": "Step {{current}} / {{total}}",
  "guide.skip": "Skip",
  "guide.prev": "Back",
  "guide.next": "Next",
  "guide.finish": "Finish",
  "guide.keyboardHint": "Esc to exit · ← → to step",
  "guide.machineOfflineHint": "Connect an online machine first to start a new session.",

  // Step 1: Welcome
  "guide.tour.welcome.title": "Welcome to Hydra Dashboard",
  "guide.tour.welcome.body":
    "Take a 30-second live walkthrough of your control plane's 3 core workspaces: direct coding Sessions, multi-agent Co-Workers, and automated Workflows. Click Next to begin!",

  // Step 2: Machines & Security
  "guide.tour.machine.title": "Machines & Control Safety",
  "guide.tour.machine.body":
    "Switch between online machines, enroll new hosts, or flip the Control / Read-Only safety switch here. Use the lock button on the right to unlock your Ed25519 write-signing key (locked = read-only browsing, unlocked = write actions enabled).",

  // Step 3: Projects, Sessions & + New Session
  "guide.tour.sessions.title": "Projects, Sessions & + New Session",
  "guide.tour.sessions.body":
    "Workspace groups every CLI conversation (agy, codex, omp, kimi-code) by project so chat streams, file trees, and git diffs stay isolated. Click + New Session to pick a folder, model, and permission tier.",

  // Step 4: Inbox
  "guide.tour.inbox.title": "Inbox — Focus Only on What Needs You",
  "guide.tour.inbox.body":
    "Inbox surfaces only actionable sessions: pending approvals or questions, unread replies, and errors. Clear Inbox first each day instead of hunting across dozens of terminal windows.",

  // Step 5: Co-Workers & Workrooms
  "guide.tour.coworkers.title": "Co-Workers & Workrooms",
  "guide.tour.coworkers.body":
    "Dedicated AI teammates with persistent personas (SOUL.md) and memory (MEMORY.md). Recruit teammates via AI Draft or templates, create a Workroom mounting your repo, and @mention them to collaborate on complex work.",
  "guide.tour.coworkers.cta": "Stay in Co-Workers",

  // Step 6: Workflow
  "guide.tour.workflow.title": "Workflow — Autonomous Bot Pipelines",
  "guide.tour.workflow.body":
    "Built for repeatable, parallel delivery with review gates (like Dev → Review → Merge). Click AI Create to describe a Task, Bot, or full multi-bot pipeline in plain language, preview & explicitly Trust it, then monitor approvals in Needs You.",
  "guide.tour.workflow.cta": "Stay in Workflow",

  // Step 7: Settings (all 5 modules + Vault footnote)
  "guide.tour.settings.title": "Settings — Global & Machine Control Center",
  "guide.tour.settings.body":
    "Manage appearance, mobile access, skills, CLI accounts, and fleet updates in one place:",
  "guide.tour.settings.appearanceLabel": "Appearance",
  "guide.tour.settings.appearanceDetail": "Switch light/dark themes and visual preferences.",
  "guide.tour.settings.mobileLabel": "Mobile & Tailscale",
  "guide.tour.settings.mobileDetail": "Pair phone PWAs via QR code and private Tailscale HTTPS.",
  "guide.tour.settings.machineSkillsLabel": "Machine & Skills",
  "guide.tour.settings.machineSkillsDetail":
    "Sync Hydra Skills to your CLIs, toggle Control/Read-Only, configure proxy/mirror, or revoke a host.",
  "guide.tour.settings.cliAccountsLabel": "CLI Accounts",
  "guide.tour.settings.cliAccountsDetail":
    "Sign in and hot-switch agy, codex, omp, and kimi-code OAuth accounts.",
  "guide.tour.settings.systemUpdatesLabel": "System Updates",
  "guide.tour.settings.systemUpdatesDetail": "One-click OTA upgrades for Hub and online agents.",
  "guide.tour.settings.vaultNote":
    "Note: Your Ed25519 write-signing Vault key is unlocked via the lock button in the top bar.",
  "guide.tour.settings.cta": "Open Settings",

  // Step 8: Finish & Replay
  "guide.tour.finish.title": "You're All Set! Replay Anytime",
  "guide.tour.finish.body":
    "Click this guide button in the top bar whenever you want to replay the tour. Start your first session now, sync Skills, or recruit your first Co-Worker!",
  "guide.tour.finish.cta": "New Session",
} as const;
