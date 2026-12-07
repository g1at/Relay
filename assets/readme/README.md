# README 界面截图

以下图片采自 Relay 3.2.0 的 Windows Electron 界面。演示项目是一场虚构的周末阅读活动。会话、记忆、技能和存储统计均使用合成数据。

| 截图 | 展示内容 | 像素尺寸 |
| --- | --- | --- |
| [浅色工作区](workspace-light.png) · [深色工作区](workspace-dark.png) | 在对话旁预览 Markdown 格式的活动筹备清单 | 1680 × 1050 |
| [引用对话](conversation-reference.png) | 从六轮读者访谈中选取第 1、3 轮 | 1680 × 1050 |
| [设备存储](storage.png) | 存储概览、按用途排列的占用和单独列出的项目成果 | 1680 × 1050 |
| [记忆](memory.png) | 全局偏好、项目记忆、回收站和整理入口 | 1680 × 1050 |
| [技能](skills.png) | 在插件页查找或导入技能，卡片中展示六个示例技能 | 1680 × 1050 |
| [快捷对话](quick-chat.png) | 在桌面小窗中起草活动报名提醒 | 800 × 780 |

## 重新采集

在已安装项目依赖的 Windows 环境中，从仓库根目录运行下列命令。两份脚本都加载仓库的实际界面，在独立的 Electron 配置目录中注入内存测试数据，并阻止远程网络请求。

```powershell
.\node_modules\.bin\electron.cmd build/capture-readme.cjs
.\node_modules\.bin\electron.cmd build/capture-readme-reference-storage.cjs
```

[工作区、记忆、技能与小窗的采集脚本](../../build/capture-readme.cjs) 将图片写入 `.codex-tmp/readme-capture/`。[引用对话与设备存储的采集脚本](../../build/capture-readme-reference-storage.cjs) 写入 `.codex-tmp/readme-reference-storage/`。两个目录各有一份 `capture-evidence.json`，记录版本、采集时间、界面错误、网络请求和图片哈希。

目视检查后，从上述目录复制对应 PNG，按采集结果更新 [manifest.json](manifest.json)，再运行 `node build/check-public-docs.cjs` 核对文档链接与图片哈希。截图使用应用自带的 MiSans 字体，许可见[第三方声明](../../THIRD_PARTY_NOTICES.md)。
