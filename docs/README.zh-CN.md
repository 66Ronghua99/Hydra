<p align="center">
  <img src="../web/public/icons/icon-512.png" alt="Hydra" width="56" height="56" />
</p>

<h1 align="center">Hydra</h1>

<p align="center">
  <a href="../LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT License" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-0f172a" alt="Platforms" />
  <a href="https://github.com/66Ronghua99/Hydra/releases"><img src="https://img.shields.io/github/v/release/66Ronghua99/Hydra?label=release" alt="Release" /></a>
</p>

<p align="center">
  <a href="../README.md">English</a> · <strong>中文</strong>
</p>

<h2 align="center">一个桌面工作台，掌控你所有机器上的编码 Agent。</h2>

<p align="center">
  在 Mac、Windows 电脑与 Linux 服务器上统一驱动 Codex、Antigravity、OMP、Kimi Code、Claude Code、OpenCode 与 Qwen Code。<br />
  打开 Hydra 即可直接操作本机——零配置、零登录、零上云；同一局域网或 Tailscale 下用 6 位配对码直连其他设备。
</p>

<h3 align="center">
  <a href="#安装">下载安装</a> · <a href="getting-started.md">快速上手 →</a> · <a href="bots-guide.md">Bot 团队 →</a>
</h3>

<p align="center">
  <img src="assets/workbench-native-cli.png" alt="Hydra 工作台：原生 CLI 对话、工具审批与实时 Git Diff" width="920" />
</p>

---

## 核心能力

### 打开即用，P2P 多机直连
在 macOS、Windows 或 Linux 上打开 **Hydra** 即可立刻驱动本机编码 Agent——无需命令行、无需登录页，也无需单独部署中枢服务器。需要管理其他电脑或无界面 Linux 服务器时，点击 **+ 添加设备** 即可在局域网或 Tailscale 中自动发现，输入 6 位配对码秒级直连。[快速上手 →](getting-started.md)

### 自主 Bot 团队与 Workrooms
用自然语言描述你想要的工作流，让 AI 团队在隔离的 Git Worktree 中并行开发、代码审查并自动验证。只在真正需要你拍板时推送提醒，一键审批方案、合并与升级请求。[Bot 团队指南 →](bots-guide.md)

<p align="center">
  <img src="assets/bot-army-tasks.png" alt="Hydra 自主 Bot 团队、并行 Worktree 任务与一键审批" width="880" />
</p>

### 默认私密，数据零上云
源码与会话记录始终留在你自己的机器上。设备间采用双向 Ed25519 TLS 1.3 证书钉扎直连，每一次写操作都在目标机器本地由 `ControlGuard` 独立验签，设置内多机切换彼此严格隔离。[安全架构 →](security.md)

### 应用内一键更新，会话不中断
直接在 **设置 → 系统更新** 中升级本机 **Hydra** 桌面端与已配对的远端节点，全程自动校验 SHA-256。macOS 与 Linux 下由 `runtime-broker` 保活正在运行的本地会话，更新重启期间不中断活跃任务。

**更多开箱即用的体验：**
- **多机统一工作台** — 在本机与远端节点间无缝切换，支持文件树浏览、受控编辑、图片/PDF/视频预览与实时 Git Diff。
- **共享 Linux 服务器免 `sudo` 接入** — 纯用户态运行，轻松接入多人共享 Linux 与 GPU 服务器。[共享 Linux 指南 →](shared-linux.md)
- **会话实时调控** — 对话中途随时切换模型、推理强度与权限模式，或一键接管本地 `tmux` 会话。
- **可选独立自托管 Server Hub 与手机 PWA** — 如需手机端访问、离线推送或公网 VPS 部署，可单独运行 **Hydra Server Hub**。[自托管指南 →](self-hosting.md)

---

## 支持的编码 Agent

<p>
  <kbd>Codex</kbd> · <kbd>Antigravity (agy)</kbd> · <kbd>OMP</kbd> · <kbd>Kimi Code</kbd> · <kbd>Claude Code</kbd> · <kbd>OpenCode</kbd> · <kbd>Qwen Code</kbd>
</p>

---

## 安装

### 1. Hydra 桌面客户端（推荐 — macOS、Windows & Linux）
下载一体化 **Hydra** 安装包（内置全部运行组件，打开即用）：
- [macOS Apple Silicon (.dmg)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-darwin-arm64.dmg)
- [Windows x64 (.exe)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-windows-amd64-setup.exe)
- [Linux x64 (.deb)](https://github.com/66Ronghua99/Hydra/releases/latest/download/hydra-linux-amd64.deb)
- [Android 直连客户端 (.apk — dev-latest)](https://github.com/66Ronghua99/Hydra/releases/download/dev-latest/hydra-android.apk) · [Android 上手指南 →](mobile-android.md)
- [全部版本与校验文件](https://github.com/66Ronghua99/Hydra/releases)

> [!NOTE]
> **首次启动与签名说明**
> - **macOS**：官方发布包已使用 Apple Developer ID 签名并通过 Apple 公证，可直接打开。（仅未签名的本地或 Fork 构建需要执行 `xattr -cr "/Applications/Hydra.app"`。）
> - **Windows**：开源构建尚未购买 EV 代码签名证书，SmartScreen 可能提示「Windows 已保护你的电脑」——点击 **「更多信息」→「仍要运行」** 即可（可先对照 Release 页的 `hydra-desktop-checksums.txt` 校验 SHA-256）。
> - [完整安装与排查指南 →](getting-started.md#troubleshooting-app-wont-open-after-installing)

打开 **Hydra** 即可立即操作本机。如需添加另一台安装了 Hydra 的电脑，在目标设备点击顶栏 **配对** 获取 6 位配对码，在当前桌面端点击 **+ 添加设备** 输入即可。

### 2. 连接无界面 Linux 服务器（无需部署 Hub）
在 Linux 服务器上运行两行命令安装 P2P 节点并显示 6 位配对码：

```bash
curl -fsSL https://raw.githubusercontent.com/66Ronghua99/Hydra/main/scripts/install.sh | bash -s -- --role peer
hydra pair --wait
```

随后在桌面端 **Hydra** 点击 **+ 添加设备**，输入终端显示的 6 位数字即可直连。

### 3. 独立自托管 Hydra Server Hub（可选 — Remote Web 与手机 PWA）
如果你希望通过手机浏览器/PWA 远程使用、接收离线推送或部署在公网 VPS 上，请参阅 [自托管与源码构建指南 →](self-hosting.md)。

---

## 文档导航

- [快速上手](getting-started.md) — 桌面端 P2P 安装、多机与无头 Linux 配对、应用内更新与安全卸载
- [Hydra 移动端（Android）](mobile-android.md) — 独立直连 Android `.apk` 下载、局域网/Tailscale 扫码配对与签名发布指南
- [Bot 团队与 Workrooms](bots-guide.md) — 并行 Worktree 自主开发、验证门禁与人工审批
- [共享 Linux 服务器](shared-linux.md) — 无 `sudo` 接入、私有网络隔离与最小权限 ACL
- [安全架构](security.md) — P2P TLS 证书钉扎、本地独立验签、纯内存 Hub 与威胁模型
- [自托管与源码构建](self-hosting.md) — 独立 Hydra Server Hub（Tailscale / VPS + Caddy）、手机 PWA 与源码编译

---

## 参与开发

欢迎提交 Issue 与 PR。架构红线与贡献规范请参阅 [AGENTS.md](../AGENTS.md)，本地编译与测试命令见 [自托管与源码构建](self-hosting.md)。

## 开源协议

基于 [MIT License](../LICENSE) 发布。
