<p align="center">
  <img src="../web/public/icons/icon-512.png" alt="Hydra" width="56" height="56" />
</p>

<h1 align="center">Hydra</h1>

<p align="center">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20Mobile%20PWA-0f172a" alt="Platforms" />
  <a href="https://github.com/66Ronghua99/Hydra/releases"><img src="https://img.shields.io/github/v/release/66Ronghua99/Hydra?include_prereleases&label=release" alt="Release" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <strong>中文</strong>
</p>

<h2 align="center">随时随地，掌控你的本地编码 Agent。</h2>

<p align="center">
  连接运行在你 Mac、Windows 电脑、Linux 工作站或共享服务器上的 Codex、Antigravity、OMP 与 Kimi Code。<br />
  单机开箱即用，也可随时一键扩展至手机与多机协作——代码始终留在你自己的机器上，绝不上云。
</p>

<h3 align="center">
  <a href="#安装">下载安装</a> · <a href="getting-started.md">快速上手 →</a> · <a href="bots-guide.md">Bot 团队 →</a>
</h3>

<p align="center">
  <img src="assets/workbench-native-cli.png" alt="Hydra 工作台：原生 CLI 对话、工具审批与实时 Git Diff" width="920" />
</p>

---

## 核心能力

### 随时随地驱动原生 Agent
将 Mac、工作站和远程服务器上的本地 CLI 编码代理统一汇入清爽的桌面与移动端工作台。原生对话、浏览文件、查看实时 Git Diff、一键审批工具调用，完整保留 CLI 原有的模型、技能与权限体验。[快速上手 →](getting-started.md)

### 自主 Bot 团队与 Workrooms
用自然语言描述你想要的工作流，让 AI 团队在隔离的 Git Worktree 中并行开发、代码审查并自动验证。只在真正需要你拍板时推送提醒，一键审批方案、合并与升级请求。[Bot 团队指南 →](bots-guide.md)

<p align="center">
  <img src="assets/bot-army-tasks.png" alt="Hydra 自主 Bot 团队、并行 Worktree 任务与一键审批" width="880" />
</p>

### 默认私密，数据零上云
从你自己的单台电脑本地起步，零云端配置；需要手机访问或多机管理时，随时一键接入私有 Tailscale 网络，无需暴露公网端口。Hub 仅在内存中转发数据流，磁盘零源码、零对话落盘；每一次写操作都会在目标机器本地独立验签后才执行。[安全架构 →](security.md)

### 共享服务器同样开箱即用
即使是没有 `sudo` 权限的多人共享 Linux 或 GPU 服务器也能安全接入。全程用户态运行，不开放任何本地代理端口，开箱提供最小权限网络隔离。[共享 Linux 指南 →](shared-linux.md)

**更多开箱即用的体验：**
- **手机 PWA 与离线推送** — 在 iOS / Android 上添加到主屏幕即得全屏体验，需要你处理时通过 Bark、ntfy 或 Webhook 及时提醒。
- **一体化 Hydra Companion 桌面应用** — 原生支持 macOS、Windows 与 Linux。单机开箱即用，无需终端或 Tailscale；准备好后可在界面内一键切换至 Tailscale 远程与多机模式。
- **内置一键更新** — 在界面内直接升级 Hub、受控节点与桌面伴侣，全程自动校验 SHA-256，异常自动回滚。
- **只读文件树与 Git Diff** — 在手机上安全浏览项目目录、查看文件内容与分支改动。
- **离线扫码接入** — 扫描本地生成的二维码，几秒钟即可在手机上打开你的私有工作台。
- **会话实时调控** — 对话中途随时切换模型、推理强度与权限模式，或一键接管本地 `tmux` 会话。

---

## 支持的编码 Agent

<p>
  <kbd>Codex</kbd> · <kbd>Antigravity (agy)</kbd> · <kbd>OMP</kbd> · <kbd>Kimi Code</kbd> · <kbd>OpenCode</kbd> · <kbd>Qwen Code</kbd> · <kbd>Claude Code</kbd>
</p>

---

## 安装

### 桌面应用（推荐 — macOS、Windows & Linux）
下载一体化 **Hydra Companion** 安装包（内置全部运行组件）：
- [macOS Apple Silicon (.dmg)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-darwin-arm64.dmg)
- [Windows x64 (.exe)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-windows-amd64-setup.exe)
- [Linux x64 (.deb)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-companion-linux-amd64.deb)
- [全部版本](https://github.com/66Ronghua99/Hydra/releases)

> [!NOTE]
> **首次启动说明（开源未签名构建）**
> - **macOS**（提示「已损坏，无法打开」或「Apple 无法验证」）：
>   - **方式一（推荐，终端一行命令）**：将 **Hydra Companion.app** 拖入「应用程序」后执行 `xattr -cr "/Applications/Hydra Companion.app"`（或在打开 DMG 前先执行 `xattr -cr ~/Downloads/hydra-companion-darwin-arm64.dmg`）。
>   - **方式二（系统设置，兼容 macOS Sequoia）**：打开 **系统设置 → 隐私与安全性 → 仍要打开**。
> - **Windows**（SmartScreen 提示「Windows 已保护你的电脑」）：点击 **「更多信息」→「仍要运行」**（可先对照 GitHub Release 页面附带的 `hydra-companion-checksums.txt` 校验 SHA-256）。
> - [完整安装与排查指南 →](getting-started.md#troubleshooting-app-wont-open-after-installing)

打开 **Hydra Companion**，选择 **本地单机模式**，设置凭据与工作区目录即可在浏览器启动工作台——无需命令行，也无需提前安装 Tailscale。后续需要手机访问或接入其他电脑时，可在桌面伴侣内一键切换为 **Tailscale 远程/多机模式**。[快速上手 →](getting-started.md)

### 命令行安装 / 无界面服务器（macOS & Linux）
```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/dev/scripts/install.sh | bash
```

适合无图形界面的服务器或无 `sudo` 权限的多人共享 Linux 主机；Tailscale 配置、代理/镜像加速与安全卸载请参阅 [快速上手指南](getting-started.md)。

### 手机端（iOS & Android）
在 Hydra Companion 中开启 **Tailscale 远程模式** 后，用手机扫描二维码并选择 **添加到主屏幕**，即可获得全屏 PWA 体验。[手机端配置 →](getting-started.md#mobile-pwa)

---

## 文档导航

- [快速上手](getting-started.md) — 桌面端一键本地安装、一键升级 Tailscale 远程/多机、手机 PWA、自动更新与安全卸载
- [Bot 团队与 Workrooms](bots-guide.md) — 并行 Worktree 自主开发、验证门禁与人工审批
- [共享 Linux 服务器](shared-linux.md) — 无 `sudo` 接入、私有网络隔离与最小权限 ACL
- [安全架构](security.md) — 纯内存转发中枢、本地独立验签与威胁模型
- [自托管与源码构建](self-hosting.md) — 公网 VPS + Caddy 部署、本地单机模式与源码编译

---

## 参与开发

欢迎提交 Issue 与 PR。架构红线与贡献规范请参阅 [AGENTS.md](../AGENTS.md)，本地编译与测试命令见 [自托管与源码构建](self-hosting.md)。

## 开源协议

基于 [MIT License](../LICENSE) 发布。
