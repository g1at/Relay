<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="renderer/logo-dark.svg">
    <img src="renderer/logo.svg" alt="Relay 标志" width="72">
  </picture>
</p>

<h1 align="center">Relay</h1>
<p align="center">Windows 上的 AI 项目工作区。让模型读取本地资料，在对话旁边打开它写好的文件，也可以把以前讨论过的内容带进新对话。</p>
<p align="center">
  <strong><a href="https://github.com/g1at/Relay/releases/download/v3.2.0/Relay-3.2.0-Setup.exe">下载 Relay 3.2.0 · Windows x64</a></strong>
  &nbsp;·&nbsp; <a href="distribution/release-notes/v3.2.0.md">更新说明</a>
  &nbsp;·&nbsp; <a href="#开始使用">开始使用</a>
  &nbsp;·&nbsp; <a href="#本地开发">本地开发</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/readme/workspace-dark.png">
  <img src="assets/readme/workspace-light.png" alt="Relay 阅读活动项目，中间讨论筹备工作，右侧预览生成的活动清单" width="100%">
</picture>

## 开始使用

1. **安装桌面版。** 下载页首的 Windows x64 安装包并运行。已有用户也可以在应用内检查更新。手动升级前先保存工作并退出 Relay，包括托盘实例。[GitHub 正式版与校验文件](https://github.com/g1at/Relay/releases/tag/v3.2.0)
2. **连接模型。** 打开「设置 → 服务商 → 添加服务商」，填写名称、网关 URL 和 API Key，把支持工具调用的模型分配给要使用的对话档位，点击「保存服务商」。对话服务需要兼容 Anthropic Messages 接口。桌面版内置 Claude Agent SDK 运行时。使用 Relay 无需注册账号，模型费用按所选服务商的规则结算。
3. **打开项目，试一次文件交付。** 新建对话，在输入框下方点「选择项目」，选取要处理的本地项目。例如，项目里有一份活动方案和几次讨论记录时，可以问「把已确定的待办整理成表格，列出负责人和截止时间，保存为筹备清单.md」。点回复中的文件链接，在右侧核对内容。

<details>
<summary>用 PowerShell 安装或升级</summary>

在 Windows PowerShell 5.1 或 PowerShell 7 中运行以下命令。脚本会校验安装包大小和 SHA-256，升级时沿用已登记的安装目录和范围。

```powershell
& ([scriptblock]::Create((irm 'https://raw.githubusercontent.com/g1at/Relay/main/distribution/install.ps1')))
```

要只下载或指定版本，可使用 `-DownloadOnly` 或 `-Version 3.2.0`。[命令行安装说明](distribution/README.md)

</details>

## 在新对话里引用以前的讨论

写活动邀请时，可以直接引用上次的读者访谈。打开新对话，在输入框点 **「＋ → 引用对话」**，搜索之前的会话。想参考整场访谈就选「整段对话」。只关心选书和活动时间，可以选「指定轮次」，勾选图中的第 1、3 轮。每轮详情默认折叠，可展开确认内容。选好后，照常输入自己的问题。

<img src="assets/readme/conversation-reference.png" alt="引用对话窗口，左侧查找历史会话，右侧预览并选择要引用的轮次" width="100%">

模型可以按需搜索和读取选中轮次的问答、已保存的工具操作与结果，以及登记过的交付文件清单。「整段对话」包含选择当时已有的轮次。引用依赖本机的原会话记录，删除原记录后，相应内容可能无法再读取。

## 查看哪些文件占了空间

打开 **「设置 → 存储」**。选「用途」可以看过程文件、产出结果、附件、对话历史分别占了多少空间。要找大目录，切到「位置」。要追溯某次任务，切到「会话」。展开明细可打开对应位置或跳回关联对话。项目目录里已登记的成果单独列出。

<img src="assets/readme/storage.png" alt="设备存储页展示本地占用总量、上次统计时间，以及按用途、位置或会话查看明细的入口" width="100%">

首次打开时会自动扫描。只要上次的统计结果可用，再打开页面或重启应用都会直接显示那次的结果和时间。需要最新数据时，点击右上角的「重新统计」。

## 管理记忆和技能

**记忆**适合保存写作偏好、项目约定这类会反复用到的信息。在「设置 → 个性化」可以查看记忆内容、来源和适用范围。列表下方的「立即整理」和「整理与维护」用来处理已有记忆。回收站集中展示失效和手动移除的条目。手动移入后，该条记忆就会停止使用，之后可恢复或永久删除。

<img src="assets/readme/memory.png" alt="个性化设置中的 Relay 记忆、回收站，以及列表下方的整理与维护入口" width="100%">

**技能**适合保存一套可重复执行的步骤，例如按固定格式整理周报。从左侧栏打开「插件」，可以管理技能、Agent 和 MCP 工具。未固定的入口可在「探索」中找到。3.2.0 会合并同一轮对话的重复技能复盘请求，也会跳过内容相同的候选和已安装技能，减少重复提醒。

<details>
<summary>查看技能管理界面</summary>

<img src="assets/readme/skills.png" alt="插件页中的技能列表、搜索和导入入口，使用示例技能展示" width="100%">

</details>

## 日常工作入口

| 想做什么 | 从哪里开始 |
| --- | --- |
| 查找以前说过的话 | 按 `Ctrl+K` 搜索标题或对话正文，点结果定位到对应内容。 |
| 检查交付物 | 在右侧工作区预览文档与源码，打开终端运行项目，或在「审查」查看 Git 变更。 |
| 处理网页 | 打开内置浏览器，查看网页或本地 HTML。任务操作页面时可以接管浏览器。 |
| 跟进长任务 | 在对话中展开工具卡片查看调用参数与结果，运行中可补充要求、处理审批。退出后可从已保存的进度手动继续。 |
| 临时问个问题 | 按 `Alt+Space` 或点击桌面悬浮球打开快捷对话，需要检查文件时再回到主窗口。 |

<details>
<summary>查看快捷对话小窗</summary>

<p align="center"><img src="assets/readme/quick-chat.png" alt="快捷对话小窗展示活动通知草稿和追问输入框" width="480"></p>

</details>

「AI 创作」支持按所配置模型的能力生成图片或视频，可在「资料库」查看生成的内容。要定期运行一项工作，可在「定时任务」设置执行时间，并让 Relay 保持运行。

## 本地数据与权限

- 对话历史、设置和服务商配置保存在本机。服务商凭据通过系统安全存储加密。调用模型或外部 MCP 服务时，完成任务所需的内容会发送到配置的服务。
- 项目文件夹是任务的默认工作目录。工具能访问哪些文件、是否需要审批，由当前权限设置和工具规则决定。
- 技能和 Agent 可与同机的 Claude Code 共用。Relay 的记忆存放在 `~/.claude/relay-memory`。任务可在 Windows 中执行，也可选择已安装的 WSL 发行版。

## 本地开发

开发环境使用 Windows x64、Git 和 Node.js 24.x。界面基于 Electron 和原生 HTML、CSS、JavaScript，任务使用 Claude Agent SDK，终端使用 node-pty 和 xterm.js。原生模块所需的 Visual Studio C++ 工具链和 Python 版本见[贡献指南](CONTRIBUTING.md)。

```powershell
git clone https://github.com/g1at/Relay.git
cd Relay
npm ci
npm start
```

运行 `npm test` 检查 JavaScript 回归，`npm run test:ui` 在 Windows 图形环境中检查界面。要构建本地安装包，可运行 `npm run build -- --x64 --publish never`。[主进程结构](src/main/README.md) · [发布指南](distribution/PUBLISHING.md)

本文截图来自 Relay 3.2.0 的实际界面，使用合成项目和会话数据。[截图来源与复现](assets/readme/README.md)

## 贡献与许可

欢迎提交可复现的问题或改进建议。安全问题请使用私密报告渠道。[提交问题](https://github.com/g1at/Relay/issues/new/choose) · [贡献指南](CONTRIBUTING.md) · [安全报告](SECURITY.md)

Relay 原创代码 © 2026 g0at，采用 Apache License 2.0。Claude Agent SDK、MiSans 字体和其他第三方组件分别遵循各自的许可。[LICENSE](LICENSE) · [NOTICE](NOTICE) · [第三方声明](THIRD_PARTY_NOTICES.md)
