import type { EN_ONBOARDING } from "../en/onboarding.js";

export const ZH_CN_ONBOARDING: Record<keyof typeof EN_ONBOARDING, string> = {
  "guide.headerButton": "使用指南",
  "guide.headerButtonAria": "打开 Hydra 使用指南",
  "guide.title": "欢迎使用 Hydra 工作台",
  "guide.subtitle": "4 页图文速览，帮你快速上手远程 AI 编程工作台。",
  "guide.closeAria": "关闭使用指南",
  "guide.navAria": "指南章节目录",
  "guide.stepProgress": "第 {{current}} / {{total}} 页",
  "guide.skip": "跳过",
  "guide.prev": "上一步",
  "guide.next": "下一步",
  "guide.finish": "开始使用 Hydra",
  "guide.keyboardHint": "Esc 关闭 · ← → 翻页",
  "guide.machineOfflineHint": "请先接入至少一台在线机器，即可新建会话。",

  // Page 1: Workbench & Sessions
  "guide.page1.shortTitle": "新建会话",
  "guide.page1.badge": "01 · 工作台入门",
  "guide.page1.title": "工作台结构 & 开启新聊天 Session",
  "guide.page1.lead":
    "Hydra 按「机器 → 项目」分层管理所有 AI 会话，确保上下文、工作区目录和权限边界清晰隔离。",
  "guide.page1.point1Title": "4 步开启一个新会话",
  "guide.page1.point1Body":
    "依次选定目标机器、授权项目目录与 CLI（agy / codex / omp / kimi-code），并按需调整模型、推理强度、4 级权限（只读 < 默认 < 工作区写入 < 完全访问）与 Plan 模式。",
  "guide.page1.point2Title": "为什么按机器与项目分层",
  "guide.page1.point2Body":
    "每个项目拥有独立的会话树、文件浏览器与 Git Diff 视角，多任务并行互不干扰。",
  "guide.page1.point3Title": "首次写操作前解锁签名密钥",
  "guide.page1.point3Body":
    "点击顶栏锁图标输入 Vault Passphrase，即可在当前浏览器解锁 Ed25519 写签名保护。",
  "guide.page1.cta": "新建一个会话",
  "guide.page1.svg.header": "机器选择器",
  "guide.page1.svg.newSession": "+ 新建会话",
  "guide.page1.svg.vault": "签名密钥",
  "guide.page1.svg.sidebarTitle": "项目与会话树",
  "guide.page1.svg.projectA": "my-app",
  "guide.page1.svg.projectB": "api-core",
  "guide.page1.svg.chatTitle": "主对话区",
  "guide.page1.svg.controls": "CLI · 模型 · 推理强度 · 4 级权限 · Plan",
  "guide.page1.svg.callout1": "① 机器 & 新建",
  "guide.page1.svg.callout2": "② 项目会话树",
  "guide.page1.svg.callout3": "③ 对话与控制栏",

  // Page 2: Settings
  "guide.page2.shortTitle": "Settings",
  "guide.page2.badge": "02 · Settings 导览",
  "guide.page2.title": "Settings 里有什么？Skills、Accounts 与更新",
  "guide.page2.lead":
    "从顶栏机器选择器进入 Settings，集中管理技能同步、CLI 模型账号、机器权限与在线升级。",
  "guide.page2.skillsTitle": "Skills 管理与同步（最重要！）",
  "guide.page2.skillsBody":
    "在 Settings → 机器与 Skills 中一键同步 Hydra 技能到各 CLI——同步后，聊天里的 AI 才具备自动为你构建和派发 Hydra Workflow 的能力。",
  "guide.page2.accountsTitle": "Accounts 账号与模型登录",
  "guide.page2.accountsBody":
    "统一查看各编程 CLI 的账号认证状态、登录与切换模型配额，无需反复切终端。",
  "guide.page2.machineTitle": "机器授权目录与系统更新",
  "guide.page2.machineBody":
    "随时查看授权工作区目录、切换「只读 / 控制」模式，或在 System Updates 一键 OTA 升级 Hub 与在线 Agent（琥珀圆点表示有可同步/更新项）。",
  "guide.page2.cta": "打开 Settings → Skills",
  "guide.page2.svg.navTitle": "设置中心",
  "guide.page2.svg.navSkills": "机器与 Skills",
  "guide.page2.svg.navAccounts": "模型账号",
  "guide.page2.svg.navUpdates": "系统更新",
  "guide.page2.svg.syncBadge": "建议同步",
  "guide.page2.svg.skillsHeader": "Hydra Skills 同步",
  "guide.page2.svg.skillsHint": "同步后聊天 AI 才能自动构建 Workflow",
  "guide.page2.svg.syncAction": "一键同步",
  "guide.page2.svg.cardAccounts": "CLI 模型账号",
  "guide.page2.svg.cardMode": "只读 / 控制模式",
  "guide.page2.svg.cardUpdates": "Hub & Agent OTA",

  // Page 3: Co-Workers & Workrooms
  "guide.page3.shortTitle": "Co-Workers",
  "guide.page3.badge": "03 · 多角色协作",
  "guide.page3.title": "Co-Workers & Workrooms：多角色 AI 团队协作",
  "guide.page3.lead":
    "在共享 Workroom 中挂载同一项目，让多个专职 AI 角色异步接力并行推进，只在关键节点叫你拍板。",
  "guide.page3.whenTitle": "什么时候用 Workroom",
  "guide.page3.whenBody":
    "适合复杂跨文件任务、需要 PM / 开发 / 审查 / QA 分工协作，或希望后台持续推进并在关键决策点通过 Needs You 提醒你介入的场景。",
  "guide.page3.recruitTitle": "快速招募 / 创建 Co-Worker",
  "guide.page3.recruitBody":
    "在 Co-Workers 视图中，支持用自然语言让 AI 一键生成角色草稿、选用内置角色模板，或完全自定义 SOUL.md、模型与权限边界。",
  "guide.page3.cta": "前往 Co-Workers",
  "guide.page3.svg.roomTitle": "Workroom · 共享协作板",
  "guide.page3.svg.mount": "挂载项目",
  "guide.page3.svg.rolePm": "@pm · 需求",
  "guide.page3.svg.roleDev": "@dev · 开发",
  "guide.page3.svg.roleQa": "@qa · 验收",
  "guide.page3.svg.mention": "@mention 接力",
  "guide.page3.svg.needsYou": "Needs You · 请拍板",
  "guide.page3.svg.recruitBar": "+ 招募 Co-Worker：AI 草稿 · 内置模板 · 自定义 SOUL.md",

  // Page 4: Workflows AI-Native Mindset
  "guide.page4.shortTitle": "Workflows",
  "guide.page4.badge": "04 · AI-Native 心智",
  "guide.page4.title": "Workflows：纯 AI-Native，不用自己手拼配置",
  "guide.page4.lead":
    "不要自己手动去写 Bot YAML、拼 Task Schema 或手拉连线！打开普通聊天直接跟 AI 说目标即可。",
  "guide.page4.ruleTitle": "核心用法：自然语言对话 → AI 自动建 Bot & 派 Task",
  "guide.page4.ruleBody":
    "只需 3 步：① 确认 Settings → Skills 已同步最新技能 → ② 打开对应项目的普通聊天 Session，直接用自然语言说出你想自动化的流程 → ③ 让 AI 帮你设计 Bot、创建 Task 并串联派发，你在 Workflows / Tasks 看板盯进度和审批即可。",
  "guide.page4.step1": "① Settings 同步 Skills",
  "guide.page4.step2": "② 项目聊天说出目标",
  "guide.page4.step3": "③ Workflows 看板盯进度与审批",
  "guide.page4.cta": "打开新会话，让 AI 帮我建 Workflow",
  "guide.page4.svg.oldBadge": "无需传统手写",
  "guide.page4.svg.oldLine1": "手写 Bot YAML",
  "guide.page4.svg.oldLine2": "手拼 Task Schema",
  "guide.page4.svg.oldLine3": "手动拖拽连线",
  "guide.page4.svg.newBadge": "Hydra AI-Native 方式",
  "guide.page4.svg.newStep1": "项目聊天 Session",
  "guide.page4.svg.newStep1Sub": "“帮我建 PR 审查 + 验收流程”",
  "guide.page4.svg.newStep2": "AI + 已同步 Skills",
  "guide.page4.svg.newStep2Sub": "自动建 Bot、派 Task、连流程",
  "guide.page4.svg.newStep3": "Workflows 看板",
  "guide.page4.svg.newStep3Sub": "盯进度 & 关键节点审批",
};
