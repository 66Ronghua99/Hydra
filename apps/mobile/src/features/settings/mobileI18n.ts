import type { MobileLocale } from "./mobileSettings";

export const EN_MOBILE_MESSAGES = {
  // Bottom Tab Bar
  "tabs.inbox": "Inbox",
  "tabs.sessions": "Sessions",
  "tabs.workrooms": "Workrooms",
  "tabs.machines": "Machines",

  // App Root
  "app.initFailed": "Initialization Failed",
  "app.initErrorFallback": "Failed to initialize Hydra key store.",
  "app.unlockingIdentity": "Unlocking device identity...",
  "app.files": "Files",
  "app.identityNotReady": "Controller identity not ready.",

  // Machines Screen
  "machines.heading": "Machines",
  "machines.subheading": "Direct TLS 1.3 P2P · {{controllerId}}",
  "machines.scanQr": "Scan QR",
  "machines.manual": "Manual",
  "machines.settingsAria": "Settings and Diagnostics",
  "machines.pairedHosts": "Paired Hosts ({{count}})",
  "machines.emptyTitle": "No machines paired yet",
  "machines.emptyDesc":
    "Scan the QR code from Hydra Desktop or run `hydra pair` on any Linux/macOS server, or enter a Tailscale IP manually.",
  "machines.tailscaleHeading": "Tailscale Network Discovery",
  "machines.tailscaleRefresh": "Discover",
  "machines.tailscaleScanning": "Scanning...",
  "machines.tailscaleNoOnlineTitle": "Connect one host first to auto-discover your Tailnet",
  "machines.tailscaleNoOnlineDesc":
    "Android cannot query Tailscale directly. Scan QR (or tap Manual with a Tailscale IP/MagicDNS) to pair your first Mac/Linux host — once online, Hydra automatically discovers all other Hydra hosts on your Tailnet. Nearby LAN scan only works on the same Wi-Fi.",
  "machines.tailscaleNoPeers":
    "No unpaired Tailscale peers found via {{count}} online host(s). Make sure 'Allow Discovery' is enabled on your other Hydra devices.",
  "machines.tailscaleUnavailable":
    "Tailscale is not active on your online host(s). You can still pair other hosts via Scan QR, Nearby LAN, or Manual address.",
  "machines.tailscaleViaHost": "via {{hosts}}",
  "machines.tailscaleReadyBadge": "Ready",
  "machines.lanHeading": "Nearby LAN (mDNS)",
  "machines.lanScan": "Scan LAN",
  "machines.lanStop": "Stop Scan",
  "machines.lanBrowsing": "Browsing _hydra-peer._tcp. on local Wi-Fi...",
  "machines.lanHint":
    "Tap Scan LAN to discover Hydra hosts with 'Allow Discovery' enabled on your same Wi-Fi network.",
  "machines.paired": "Paired",
  "machines.pair": "Pair",

  // Peer Card
  "peerCard.online": "Online",
  "peerCard.connecting": "Connecting",
  "peerCard.reconnecting": "Reconnecting",
  "peerCard.offline": "Offline",
  "peerCard.channelLan": "LAN",
  "peerCard.channelTailscale": "Tailscale",
  "peerCard.channelDirect": "Direct",
  "peerCard.channelIdle": "Idle",
  "peerCard.reconnect": "Reconnect",
  "peerCard.unpair": "Unpair",
  "peerCard.unpairTitle": "Unpair machine?",
  "peerCard.unpairDesc":
    "Remove \"{{name}}\" from this device? You will need a new pairing code or QR code to reconnect.",
  "peerCard.cancel": "Cancel",

  // Manual Pair Modal
  "manualPair.titleWithHost": "Pair with {{name}}",
  "manualPair.title": "Manual Pairing",
  "manualPair.cancel": "Cancel",
  "manualPair.addressLabel": "Host Address (Tailscale IP / DNS or LAN IP)",
  "manualPair.addressPlaceholder": "100.64.0.10:7331 or macbook.tailnet.ts.net",
  "manualPair.addressHint": "Default peer port 7331 is added automatically if omitted.",
  "manualPair.codeLabel": "6-Digit Pairing Code",
  "manualPair.submit": "Verify TLS & Pair",
  "manualPair.failed": "Pairing failed.",

  // QR Scanner Modal
  "qrScanner.title": "Scan Pairing QR",
  "qrScanner.close": "Close",
  "qrScanner.cameraReason":
    "Camera access is required to scan the Hydra pairing QR code shown on your desktop app or CLI (`hydra pair`).",
  "qrScanner.allowCamera": "Allow Camera",
  "qrScanner.hint": "Point at the QR code on Hydra Desktop or `hydra pair`",
  "qrScanner.pairing": "Pinning Ed25519 key & pairing...",
  "qrScanner.scanAgain": "Scan Again",
  "qrScanner.failed": "Pairing failed.",

  // Sessions Screen
  "sessions.heading": "Sessions",
  "sessions.subheadingOnline": "{{sessions}} session(s) across {{hosts}} online host(s)",
  "sessions.subheadingOffline": "No paired hosts online",
  "sessions.newBtn": "+ New",
  "sessions.allChip": "All ({{count}})",
  "sessions.roSuffix": " · RO",
  "sessions.noMachinesTitle": "No machines paired",
  "sessions.noMachinesDesc":
    "Pair a Hydra host via QR or Tailscale address to browse and control live coding sessions.",
  "sessions.goToMachines": "Go to Machines",
  "sessions.waitingTitle": "Waiting for paired hosts",
  "sessions.waitingDesc":
    "{{count}} paired host(s) are currently reconnecting. Pull down or check Machines tab.",
  "sessions.openMachines": "Open Machines",
  "sessions.approvalCount": "{{count}} approval",
  "sessions.unreadBadge": "NEW",
  "sessions.emptyTitle": "No sessions yet",
  "sessions.emptyDesc":
    "Tap \"+ New\" above to launch an interactive Claude, Codex, AGY, OMP, or Kimi session directly over P2P.",

  // Session Chat Screen
  "sessionChat.you": "You",
  "sessionChat.streaming": "STREAMING",
  "sessionChat.sending": "SENDING",
  "sessionChat.defaultModel": "Default model",
  "sessionChat.statusOffline": "OFFLINE",
  "sessionChat.statusWaiting": "WAITING INPUT",
  "sessionChat.statusAborting": "ABORTING",
  "sessionChat.statusRunning": "RUNNING",
  "sessionChat.readonlyBanner":
    "🔒 Read-only host — prompts, config changes, and approvals are disabled.",
  "sessionChat.loading": "Loading conversation...",
  "sessionChat.empty": "No messages yet. Send a signed prompt below to start.",
  "sessionChat.thinking": "Thinking...",
  "sessionChat.placeholderReadonly": "Read-only mode",
  "sessionChat.placeholderOffline": "Host offline — reconnecting...",
  "sessionChat.placeholderNormal": "Message agent (Ed25519 signed)...",
  "sessionChat.stop": "Stop",
  "sessionChat.send": "Send",

  // New Session Modal
  "newSession.title": "New Session",
  "newSession.close": "Close",
  "newSession.noOnline": "No paired machines are online. Connect a machine first.",
  "newSession.host": "Host",
  "newSession.roSuffix": " (RO)",
  "newSession.readonlyBanner":
    "This host is in read-only mode. Creating new sessions is blocked.",
  "newSession.cliAgent": "CLI Agent",
  "newSession.projectDir": "Project Directory",
  "newSession.projectDirPlaceholder": "/path/to/project",
  "newSession.initialPrompt": "Initial Prompt",
  "newSession.promptPlaceholder": "Describe what you want the agent to do...",
  "newSession.submit": "Start Session (Signed)",
  "newSession.failed": "Failed to create session.",

  // Session Config Modal
  "sessionConfig.title": "Session Config",
  "sessionConfig.done": "Done",
  "sessionConfig.permissionMode": "Permission Mode",
  "sessionConfig.permReadonly": "Read-only",
  "sessionConfig.permDefault": "Default",
  "sessionConfig.permWorkspace": "Workspace",
  "sessionConfig.permFullAccess": "Full Access",
  "sessionConfig.model": "Model",

  // Inbox Screen
  "inbox.heading": "Inbox",
  "inbox.subheadingPending": "{{items}} item(s) waiting for you across {{hosts}} host(s)",
  "inbox.subheadingClear": "All clear across {{hosts}} online host(s)",
  "inbox.subheadingIdle": "Needs You approvals, forms & mentions",
  "inbox.noMachinesTitle": "No machines paired",
  "inbox.noMachinesDesc":
    "Pair your Mac, Windows, or Linux Hydra hosts to approve agent actions and submit forms from one hand.",
  "inbox.pairMachine": "Pair a Machine",
  "inbox.caughtUpTitle": "You're all caught up",
  "inbox.caughtUpDesc":
    "Pending approvals, TaskHub human forms, and Workroom @owner escalations from your online machines will appear here in real time.",
  "inbox.openChat": "Open Chat",
  "inbox.workroomAttention": "Workroom requires your attention. Tap to open Workrooms.",
  "inbox.workroomStats": "{{members}} coworker(s) · {{messages}} msg(s)",
  "inbox.openWorkroom": "Open Workroom →",
  "inbox.replyPlaceholder": "Type your reply...",
  "inbox.notePlaceholder": "Optional note...",
  "inbox.readonlyNote": "Read-only host: actions disabled.",
  "inbox.reply": "Reply",
  "inbox.cancel": "Cancel",
  "inbox.approve": "Approve",
  "inbox.reject": "Reject",
  "inbox.actionFailed": "Action failed.",

  // Interaction Card
  "interaction.questionBadge": "QUESTION",
  "interaction.questionFallback": "Agent needs your input",
  "interaction.customPlaceholder": "Or type a custom answer...",
  "interaction.readonlyQuestion": "Read-only host: responses disabled.",
  "interaction.cancel": "Cancel",
  "interaction.submit": "Submit",
  "interaction.approvalBadge": "APPROVAL",
  "interaction.approvalFallback": "Action approval required",
  "interaction.approve": "Approve",
  "interaction.reject": "Reject",
  "interaction.hideDetails": "Hide details",
  "interaction.showDetails": "Show full details",
  "interaction.readonlyApproval": "Read-only host: approvals disabled.",
  "interaction.scopeSession": "SESSION",
  "interaction.scopeOnce": "ONCE",
  "interaction.sendFailed": "Failed to send response.",

  // Human Form Card
  "humanForm.commaPlaceholder": "Comma-separated values",
  "humanForm.notePlaceholder": "Optional note...",
  "humanForm.readonlyNote": "Read-only host: form submission disabled.",
  "humanForm.submitFinish": "Submit & Finish",
  "humanForm.submitBranch": "Submit → {{target}}",
  "humanForm.cancel": "Cancel",
  "humanForm.failed": "Failed to submit form.",

  // Workrooms Screen
  "workrooms.heading": "Workrooms",
  "workrooms.subheading": "{{hosts}} online host(s) · {{rooms}} room(s)",
  "workrooms.refresh": "Refresh",
  "workrooms.noHostsTitle": "No hosts connected",
  "workrooms.noHostsDesc":
    "Connect to a paired Mac or Linux machine on the Machines tab to view and message AI Coworker Workrooms.",
  "workrooms.openMachines": "Open Machines",
  "workrooms.emptyTitle": "No workrooms found",
  "workrooms.emptyDesc":
    "Connected hosts currently have no active or archived Workrooms.",
  "workrooms.needsYou": "Needs You",
  "workrooms.msgsSuffix": "{{count}} msgs",
  "workrooms.files": "Files",

  // Workroom Chat Screen
  "workroomChat.back": "← Back",
  "workroomChat.fallbackTitle": "Workroom",
  "workroomChat.needsYou": "Needs You",
  "workroomChat.files": "Files",
  "workroomChat.you": "You",
  "workroomChat.loading": "Loading workroom messages...",
  "workroomChat.loadEarlier": "Load earlier messages",
  "workroomChat.empty": "No messages in this workroom yet.",
  "workroomChat.placeholder": "Message workroom (tap @ above to mention)...",
  "workroomChat.send": "Send",
  "workroomChat.sendFailed": "Failed to send message.",

  // File Explorer Modal
  "files.fallbackTitle": "Project Explorer",
  "files.readonlySuffix": "Read-Only",
  "files.close": "Close",
  "files.tabFiles": "Files",
  "files.tabDiff": "Git Diff",
  "files.refresh": "Refresh",
  "files.backToDir": "← Back to {{dir}}",
  "files.root": "root",
  "files.loading": "Loading...",
  "files.emptyDir": "Empty directory.",
  "files.errLoadDir": "Failed to load directory.",
  "files.errLoadDiff": "Failed to load Git diff.",
  "files.errReadFile": "Failed to read file.",
} as const;

export type MobileMessageKey = keyof typeof EN_MOBILE_MESSAGES;

export const ZH_CN_MOBILE_MESSAGES: Record<MobileMessageKey, string> = {
  // Bottom Tab Bar
  "tabs.inbox": "待办",
  "tabs.sessions": "会话",
  "tabs.workrooms": "工作间",
  "tabs.machines": "主机",

  // App Root
  "app.initFailed": "初始化失败",
  "app.initErrorFallback": "初始化 Hydra 密钥库失败。",
  "app.unlockingIdentity": "正在解锁设备身份密钥...",
  "app.files": "文件",
  "app.identityNotReady": "控制端身份尚未就绪。",

  // Machines Screen
  "machines.heading": "主机",
  "machines.subheading": "直连 TLS 1.3 P2P · {{controllerId}}",
  "machines.scanQr": "扫码配对",
  "machines.manual": "手动配对",
  "machines.settingsAria": "设置与诊断",
  "machines.pairedHosts": "已配对主机 ({{count}})",
  "machines.emptyTitle": "暂未配对任何主机",
  "machines.emptyDesc":
    "使用上方「扫码配对」扫描桌面端二维码，或在 Linux/macOS 服务器运行 `hydra pair`，也可手动输入 Tailscale IP 连接。",
  "machines.tailscaleHeading": "Tailscale 网络发现",
  "machines.tailscaleRefresh": "立即发现",
  "machines.tailscaleScanning": "发现中...",
  "machines.tailscaleNoOnlineTitle": "先配对 1 台主机即可自动发现整个 Tailnet",
  "machines.tailscaleNoOnlineDesc":
    "受 Android 系统限制，手机端无法直接调用 Tailscale CLI。请先点击右上角「扫码配对」或「手动配对」（输入 Tailscale IP / MagicDNS）连接 1 台 Mac/Linux 主机；连上后将自动发现同一 Tailnet 下的全部 Hydra 主机。下方局域网扫描仅支持同一 Wi-Fi。",
  "machines.tailscaleNoPeers":
    "通过 {{count}} 台在线主机暂未发现其他未配对的 Tailscale 设备。请确认其他 Hydra 设备已开启「允许被发现」。",
  "machines.tailscaleUnavailable":
    "当前在线主机未检测到 Tailscale。你仍可通过扫码、局域网扫描或手动地址添加其他设备。",
  "machines.tailscaleViaHost": "经由 {{hosts}} 发现",
  "machines.tailscaleReadyBadge": "可配对",
  "machines.lanHeading": "局域网发现 (mDNS)",
  "machines.lanScan": "扫描局域网",
  "machines.lanStop": "停止扫描",
  "machines.lanBrowsing": "正在当前 Wi-Fi 下扫描 _hydra-peer._tcp. ...",
  "machines.lanHint":
    "点击「扫描局域网」发现在同一 Wi-Fi 下已开启「允许被发现」的 Hydra 主机。",
  "machines.paired": "已配对",
  "machines.pair": "配对",

  // Peer Card
  "peerCard.online": "在线",
  "peerCard.connecting": "连接中",
  "peerCard.reconnecting": "重连中",
  "peerCard.offline": "离线",
  "peerCard.channelLan": "局域网",
  "peerCard.channelTailscale": "Tailscale",
  "peerCard.channelDirect": "直连",
  "peerCard.channelIdle": "空闲",
  "peerCard.reconnect": "重连",
  "peerCard.unpair": "取消配对",
  "peerCard.unpairTitle": "确认取消配对？",
  "peerCard.unpairDesc":
    "将「{{name}}」从此设备移除？之后需要重新扫码或输入 6 位配对码才能连接。",
  "peerCard.cancel": "取消",

  // Manual Pair Modal
  "manualPair.titleWithHost": "配对 {{name}}",
  "manualPair.title": "手动配对",
  "manualPair.cancel": "取消",
  "manualPair.addressLabel": "主机地址（Tailscale IP / 域名或局域网 IP）",
  "manualPair.addressPlaceholder": "100.64.0.10:7331 或 macbook.tailnet.ts.net",
  "manualPair.addressHint": "省略端口时自动补全默认端口 7331。",
  "manualPair.codeLabel": "6 位临时配对码",
  "manualPair.submit": "校验 TLS 并配对",
  "manualPair.failed": "配对失败。",

  // QR Scanner Modal
  "qrScanner.title": "扫描配对二维码",
  "qrScanner.close": "关闭",
  "qrScanner.cameraReason":
    "需要相机权限以扫描 Hydra 桌面端或终端 `hydra pair` 显示的配对二维码。",
  "qrScanner.allowCamera": "允许使用相机",
  "qrScanner.hint": "将取景框对准 Hydra 桌面端或 `hydra pair` 二维码",
  "qrScanner.pairing": "正在钉扎 Ed25519 公钥并配对...",
  "qrScanner.scanAgain": "重新扫描",
  "qrScanner.failed": "配对失败。",

  // Sessions Screen
  "sessions.heading": "会话",
  "sessions.subheadingOnline": "{{hosts}} 台在线主机 · 共 {{sessions}} 个会话",
  "sessions.subheadingOffline": "暂无在线主机",
  "sessions.newBtn": "+ 新建",
  "sessions.allChip": "全部 ({{count}})",
  "sessions.roSuffix": " · 只读",
  "sessions.noMachinesTitle": "暂未配对主机",
  "sessions.noMachinesDesc":
    "请先通过扫码或 Tailscale 地址配对一台 Hydra 主机，即可浏览和控制实时编程会话。",
  "sessions.goToMachines": "前往主机页",
  "sessions.waitingTitle": "正在等待主机上线",
  "sessions.waitingDesc":
    "{{count}} 台已配对主机正在重连中，可下拉刷新或前往主机页查看连接状态。",
  "sessions.openMachines": "打开主机页",
  "sessions.approvalCount": "{{count}} 待审批",
  "sessions.unreadBadge": "新消息",
  "sessions.emptyTitle": "暂无会话",
  "sessions.emptyDesc":
    "点击右上角「+ 新建」，通过 P2P 直连启动交互式 Claude / Codex / AGY / OMP / Kimi 会话。",

  // Session Chat Screen
  "sessionChat.you": "你",
  "sessionChat.streaming": "输出中",
  "sessionChat.sending": "发送中",
  "sessionChat.defaultModel": "默认模型",
  "sessionChat.statusOffline": "离线",
  "sessionChat.statusWaiting": "等待输入",
  "sessionChat.statusAborting": "正在中止",
  "sessionChat.statusRunning": "运行中",
  "sessionChat.readonlyBanner":
    "🔒 当前主机处于只读模式 — 发送消息、修改配置与审批操作已禁用。",
  "sessionChat.loading": "正在加载对话历史...",
  "sessionChat.empty": "暂无消息，在下方输入内容即可发送签名指令。",
  "sessionChat.thinking": "思考中...",
  "sessionChat.placeholderReadonly": "只读模式",
  "sessionChat.placeholderOffline": "主机离线，正在重连...",
  "sessionChat.placeholderNormal": "向 Agent 发送消息（Ed25519 签名）...",
  "sessionChat.stop": "停止",
  "sessionChat.send": "发送",

  // New Session Modal
  "newSession.title": "新建会话",
  "newSession.close": "关闭",
  "newSession.noOnline": "暂无在线主机，请先连接一台主机。",
  "newSession.host": "目标主机",
  "newSession.roSuffix": "（只读）",
  "newSession.readonlyBanner": "该主机当前为只读模式，禁止新建会话。",
  "newSession.cliAgent": "CLI 引擎",
  "newSession.projectDir": "项目目录",
  "newSession.projectDirPlaceholder": "/path/to/project",
  "newSession.initialPrompt": "初始提示词",
  "newSession.promptPlaceholder": "描述你希望 Agent 完成的任务...",
  "newSession.submit": "启动会话（签名）",
  "newSession.failed": "创建会话失败。",

  // Session Config Modal
  "sessionConfig.title": "会话配置",
  "sessionConfig.done": "完成",
  "sessionConfig.permissionMode": "权限模式",
  "sessionConfig.permReadonly": "只读",
  "sessionConfig.permDefault": "默认",
  "sessionConfig.permWorkspace": "工作区可写",
  "sessionConfig.permFullAccess": "完全权限",
  "sessionConfig.model": "模型",

  // Inbox Screen
  "inbox.heading": "待办",
  "inbox.subheadingPending": "{{hosts}} 台主机上有 {{items}} 项等待你处理",
  "inbox.subheadingClear": "{{hosts}} 台在线主机暂无待办事项",
  "inbox.subheadingIdle": "汇总待审批操作、人工表单与工作间 @提醒",
  "inbox.noMachinesTitle": "暂未配对主机",
  "inbox.noMachinesDesc":
    "配对你的 Mac、Windows 或 Linux 主机后，即可单手审批 Agent 操作与提交表单。",
  "inbox.pairMachine": "配对主机",
  "inbox.caughtUpTitle": "全部处理完毕",
  "inbox.caughtUpDesc":
    "在线主机的操作审批、TaskHub 人工表单与工作间 @owner 升级提醒将实时显示在此。",
  "inbox.openChat": "进入会话",
  "inbox.workroomAttention": "工作间需要你的关注，点击进入查看。",
  "inbox.workroomStats": "{{members}} 位协作者 · {{messages}} 条消息",
  "inbox.openWorkroom": "进入工作间 →",
  "inbox.replyPlaceholder": "输入回复内容...",
  "inbox.notePlaceholder": "可选备注...",
  "inbox.readonlyNote": "只读主机：操作已禁用。",
  "inbox.reply": "回复",
  "inbox.cancel": "取消",
  "inbox.approve": "批准",
  "inbox.reject": "拒绝",
  "inbox.actionFailed": "操作失败。",

  // Interaction Card
  "interaction.questionBadge": "提问",
  "interaction.questionFallback": "Agent 需要你的输入",
  "interaction.customPlaceholder": "或输入自定义回答...",
  "interaction.readonlyQuestion": "只读主机：已禁用回复。",
  "interaction.cancel": "取消",
  "interaction.submit": "提交",
  "interaction.approvalBadge": "审批",
  "interaction.approvalFallback": "需要确认操作权限",
  "interaction.approve": "批准",
  "interaction.reject": "拒绝",
  "interaction.hideDetails": "收起详情",
  "interaction.showDetails": "查看完整详情",
  "interaction.readonlyApproval": "只读主机：已禁用审批。",
  "interaction.scopeSession": "本会话",
  "interaction.scopeOnce": "仅一次",
  "interaction.sendFailed": "发送响应失败。",

  // Human Form Card
  "humanForm.commaPlaceholder": "多项请用英文逗号分隔",
  "humanForm.notePlaceholder": "可选备注...",
  "humanForm.readonlyNote": "只读主机：已禁用表单提交。",
  "humanForm.submitFinish": "提交并完成",
  "humanForm.submitBranch": "提交 → {{target}}",
  "humanForm.cancel": "取消",
  "humanForm.failed": "提交表单失败。",

  // Workrooms Screen
  "workrooms.heading": "工作间",
  "workrooms.subheading": "{{hosts}} 台在线主机 · {{rooms}} 个工作间",
  "workrooms.refresh": "刷新",
  "workrooms.noHostsTitle": "暂无已连接主机",
  "workrooms.noHostsDesc":
    "请先在「主机」页连接一台已配对的 Mac 或 Linux 主机，即可查看并与 AI Coworker 工作间协作。",
  "workrooms.openMachines": "打开主机页",
  "workrooms.emptyTitle": "暂无工作间",
  "workrooms.emptyDesc": "当前已连接的主机上没有活跃或归档的工作间。",
  "workrooms.needsYou": "待你决策",
  "workrooms.msgsSuffix": "{{count}} 条消息",
  "workrooms.files": "文件",

  // Workroom Chat Screen
  "workroomChat.back": "← 返回",
  "workroomChat.fallbackTitle": "工作间",
  "workroomChat.needsYou": "待你决策",
  "workroomChat.files": "文件",
  "workroomChat.you": "你",
  "workroomChat.loading": "正在加载工作间消息...",
  "workroomChat.loadEarlier": "加载更早消息",
  "workroomChat.empty": "该工作间暂无消息。",
  "workroomChat.placeholder": "发送工作间消息（点击上方 @ 可快速提及）...",
  "workroomChat.send": "发送",
  "workroomChat.sendFailed": "发送消息失败。",

  // File Explorer Modal
  "files.fallbackTitle": "项目文件浏览",
  "files.readonlySuffix": "只读",
  "files.close": "关闭",
  "files.tabFiles": "文件",
  "files.tabDiff": "Git 变更",
  "files.refresh": "刷新",
  "files.backToDir": "← 返回 {{dir}}",
  "files.root": "根目录",
  "files.loading": "加载中...",
  "files.emptyDir": "空目录。",
  "files.errLoadDir": "加载目录失败。",
  "files.errLoadDiff": "加载 Git Diff 失败。",
  "files.errReadFile": "读取文件失败。",
};

const DICTIONARIES: Record<MobileLocale, Record<MobileMessageKey, string>> = {
  en: EN_MOBILE_MESSAGES,
  "zh-CN": ZH_CN_MOBILE_MESSAGES,
};

export function translateMobile(
  locale: MobileLocale,
  key: MobileMessageKey,
  vars?: Record<string, string | number>
): string {
  const dict = DICTIONARIES[locale] ?? EN_MOBILE_MESSAGES;
  const template = dict[key] ?? EN_MOBILE_MESSAGES[key] ?? key;
  if (!vars) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    const value = vars[name];
    return value === undefined ? "" : String(value);
  });
}
