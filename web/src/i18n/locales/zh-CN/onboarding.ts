import type { EN_ONBOARDING } from "../en/onboarding.js";

export const ZH_CN_ONBOARDING: Record<keyof typeof EN_ONBOARDING, string> = {
  "guide.headerButton": "交互导览",
  "guide.headerButtonAria": "打开 Hydra 交互导览",
  "guide.closeAria": "关闭导览",
  "guide.dotsAria": "导览步骤",
  "guide.stepProgress": "第 {{current}} / {{total}} 步",
  "guide.skip": "跳过",
  "guide.prev": "上一步",
  "guide.next": "下一步",
  "guide.finish": "完成",
  "guide.keyboardHint": "Esc 退出 · ← → 切换",
  "guide.machineOfflineHint": "请先接入至少一台在线机器，即可新建会话。",

  // Step 1: Welcome
  "guide.tour.welcome.title": "欢迎来到 Hydra 控制台",
  "guide.tour.welcome.body":
    "花 30 秒带你走一遍控制台的 3 大核心区：直接对话（Sessions）、多智能体协同（Co-Workers）与自动化流水线（Workflow）。点击「下一步」立刻开始！",

  // Step 2: Machines & Security
  "guide.tour.machine.title": "机器切换与安全总闸",
  "guide.tour.machine.body":
    "在这里切换在线开发机、接入新机器，或一键切换 Control / Read-Only 安全模式；顶栏右侧锁头按钮用于解锁 Ed25519 写入签名密钥（未解锁时只读浏览，解锁后可执行写操作）。",

  // Step 3: Projects, Sessions & + New Session
  "guide.tour.sessions.title": "项目会话与 + 新建会话",
  "guide.tour.sessions.body":
    "工作区按项目归组所有 CLI 会话（agy / codex / omp / kimi-code），点进即可聊天、看文件树与 Git Diff；点击「+ 新建会话」选好目录、模型和权限级别即可开聊。",

  // Step 4: Inbox
  "guide.tour.inbox.title": "Inbox（待处理收件箱）",
  "guide.tour.inbox.body":
    "只聚合真正需要你关注的会话——等待审批/提问、未读新回复或执行报错。每天先清 Inbox，告别在几十个终端窗口里翻找。",

  // Step 5: Co-Workers & Workrooms
  "guide.tour.coworkers.title": "Co-Workers 与协作室（Workrooms）",
  "guide.tour.coworkers.body":
    "拥有持久人设（SOUL.md）与记忆（MEMORY.md）的专职 AI 队友。用 AI Draft 或模板招募队友 → 新建 Workroom 挂载代码仓库 → 在聊天室 @队友 一起讨论、设计与推进复杂项目。",
  "guide.tour.coworkers.cta": "停留在 Co-Workers",

  // Step 6: Workflow
  "guide.tour.workflow.title": "Workflow（自动化流水线与 Bot 任务）",
  "guide.tour.workflow.body":
    "适合可重复、可并行、带门禁审核的无人值守交付（如开发 → 评审 → 合并）。点击「AI 创建」用自然语言生成 Task、Bot 或完整多 Bot 流水线，预览并显式信任后自动在隔离 Git Worktree 中运行，关键节点会出现在 Needs You。",
  "guide.tour.workflow.cta": "停留在 Workflow",

  // Step 7: Settings
  "guide.tour.settings.title": "Settings（全局与机器设置中心）",
  "guide.tour.settings.body": "集中管理界面外观、手机接入、技能同步、CLI 账号与全机队升级：",
  "guide.tour.settings.appearanceLabel": "外观（Appearance）",
  "guide.tour.settings.appearanceDetail": "切换明暗主题与界面视觉偏好。",
  "guide.tour.settings.mobileLabel": "手机与 Tailscale（Mobile & Tailscale）",
  "guide.tour.settings.mobileDetail": "手机 PWA 扫码配对与私有 Tailscale HTTPS 访问。",
  "guide.tour.settings.machineSkillsLabel": "机器与技能（Machine & Skills）",
  "guide.tour.settings.machineSkillsDetail":
    "一键同步 Hydra 内置 Skills 到各 CLI、切换只读/控制模式、配置更新代理/镜像或撤销机器。",
  "guide.tour.settings.cliAccountsLabel": "CLI 账号（CLI Accounts）",
  "guide.tour.settings.cliAccountsDetail": "统一管理并热切换 agy / codex / omp / kimi-code OAuth 账号。",
  "guide.tour.settings.systemUpdatesLabel": "系统更新（System Updates）",
  "guide.tour.settings.systemUpdatesDetail": "Hub 与全机队在线 Agent 一键 OTA 升级。",
  "guide.tour.settings.vaultNote": "提示：写入签名密钥（Vault）请在顶栏锁头按钮中解锁管理。",
  "guide.tour.settings.cta": "打开 Settings",

  // Step 8: Finish & Replay
  "guide.tour.finish.title": "准备就绪！随时重温",
  "guide.tour.finish.body":
    "随时点击顶栏这个指南按钮即可重新播放本交互导览。现在就去开启你的第一个会话、同步 Skills，或招募第一位 AI 同事吧！",
  "guide.tour.finish.cta": "新建会话",
};
