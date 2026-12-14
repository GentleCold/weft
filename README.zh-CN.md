<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**换设备，不换会话。**

一个自用的编程 agent 工作台：Claude Code、Codex 和 Antigravity，在 Windows、macOS、Android 和 iOS（自行签名安装）上驱动。

[English](README.md) | 简体中文

![平台：Windows、macOS、Android](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-88d0f5?style=flat-square&labelColor=1c1c1c)
![技术：Rust、Tauri 2、SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![许可：Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[能做什么](#能做什么) ·
[组成](#组成) ·
[快速开始](#快速开始) ·
[文档](#文档)

</div>

![一个会话：流程图、agent 机器上的图片、公式、这一轮改过的文件，右侧是工作区面板的改动页](docs/screenshots/session.png)

Agent 跑在一台或多台机器上。每个客户端看到的 Bot、会话和状态完全一致，所以可以在桌面上开始一个任务，再到手机上接着做。

名字的由来：织布机上经线固定不动，纬线（weft）在其间穿梭。这里机器和 agent 留在原地，你从任意设备在它们之间来回。

## 能做什么

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="Agent 提问，会话有自己的工作树；排队的消息等在输入框上方">
  <img src="docs/screenshots/diff.png" width="41%" alt="这一轮改过的文件的 diff，停靠在会话旁边">
  <img src="docs/screenshots/phone.png" width="11.8%" alt="手机上的同一个会话">
</p>

会话里：

- Agent 工作时照常发消息：消息会排队，可以撤回，也可以立即发送。
- Agent 的提问和权限确认，在表单里回答。
- 用 `/btw` 旁问一句，不打断当前这一轮。
- 分叉一个会话，或者让会话回到你某条消息之前。
- 几个会话分屏并排。
- 渲染 Markdown、代码高亮、数学公式和 Mermaid 图；每次编辑显示成 diff，每一轮列出改过的文件。
- 直接看到 agent 引用的它机器上的图片和文件；发消息时可以附带图片和文件。
- 按项目（一台机器上的一个目录）组织 Bot。会话可以置顶、归档，也可以单独建一个 git 工作树。
- 查看工作区：改过的文件、目录树、git 状态和提交、CLI 的技能、插件和命令，以及它会读的说明和记忆文件。
- 在会话所在的机器上、会话的目录里开终端：shell 留在那台机器上运行，每台设备看到的是同一个。
- 看 Claude Code 的子 agent 在做什么，就显示在启动它的那次调用里面。
- 搜索所有会话里说过的话，以及项目里的代码；结果直接打开到那条消息或那一行。
- 接着做在终端里开始的对话：Bot 可以打开它的 CLI 自己保存的会话。

多端之间：

- Bot、会话、状态、未读标记、排队的消息，连同打了一半的草稿，在每台设备上都一样。
- 有人看到了，会话才算已读。
- 你在用哪台设备，就由哪台提醒；都没人用时每台都提醒。手机 App 被系统冻结时，靠推送地址提醒。
- 网络慢或者断了也不碍事：设备先显示自己保存的列表和打开过的会话，不用等回应；机器连不上时发的消息，等它恢复后自动发出；几千条的长会话打开起来和短会话一样快。

每一项的具体行为见 [docs/zh-CN/guide.md](docs/zh-CN/guide.md)。

## 组成

![架构：App 向 Hub 取状态，向各台 daemon 取会话内容，都经中转](docs/design/architecture.png)

| 部分 | 运行位置 | 技术 | 职责 |
| --- | --- | --- | --- |
| Hub（`weft-hub`） | 一台常开的机器 | Rust：tokio、axum、SQLite | 机器、Bot、会话、状态和供应地址的唯一事实来源。客户端连上后先收到一份快照，之后收到变更。会话需要提醒时，由它决定通知哪台设备。 |
| Daemon（`weftd`） | 每台跑 agent 的机器 | Rust：tokio、axum、SQLite | 以结构化模式启动 agent CLI，把它们的行为转成会话条目，存储并提供给客户端。 |
| App | Windows、macOS、Android、iOS | Tauri 2 外壳 + SolidJS 客户端 | 把会话实时显示成消息、步骤（思考和工具调用）、diff、计划、提问和权限确认。 |
| 中转（`relay/`） | 你自己的 Cloudflare 账号 | TypeScript：一个 Worker 加一个 Durable Object | App、Hub 和各台 daemon 碰头的地方。把两条连接接起来，原样转发它们发的内容，自己读不了。 |

项目 = 一台机器上的一个目录。Bot = 项目里的一个 CLI 加上启动参数（模型、权限模式、环境变量）。一个项目可以有几个 Bot，一个 Bot 下可以有任意多个会话。

Hub 只承载控制面。会话内容在客户端和拥有该会话的 daemon 之间直接传输。每个条目都有位置和版本号，客户端重连后只请求自己持有的最新版本之后的变化。

各部分都不在网络上监听。Hub 和每台 daemon 各保持一条到中转的连接，要找它们的一方（App，或者向 Hub 报到的 daemon）在中转上和它们碰头。设备和机器在哪个网络都可以，只要连得上中转，也不用开放任何端口。经过中转的内容是端到端加密的，密钥中转拿不到。

## 快速开始

需要一个 Cloudflare 账号（免费套餐足够）、一台常开的机器跑 Hub，以及 [release](../../releases) 里的文件。

```
# 只做一次：把中转部署到你自己的 Cloudflare 账号
cd relay && npm ci
npx wrangler login
npx wrangler deploy --domain relay.example.com

# 在常开的那台机器上
weft-hub --relay relay.example.com
weft-hub token                      # 打印 daemon 加入时用的令牌

# 在每台跑 agent 的机器上（PATH 里要有 claude、codex 或 agy）
weftd --relay relay.example.com --token <令牌>

# 每加一台设备：打印一个配对码，用 App 扫码或粘贴
weft-hub pair
```

然后在 App 的设置里填模型供应方，新建 Bot，开始会话。

完整步骤见 [docs/zh-CN/setup.md](docs/zh-CN/setup.md)，每一步后面都有检查方法：下载哪个文件、把程序托管成服务、代理、把外人挡在中转之外、更新，以及各条报错的含义。这份文件也可以直接交给 agent，让它代为安装。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/zh-CN/guide.md) | 会话里能做什么、多端如何保持一致、权限模式 |
| [安装](docs/zh-CN/setup.md) | 安装、配对、托管成服务、更新、排查问题 |
| [网络与安全](docs/zh-CN/security.md) | 哪些内容加密、中转能看到什么、外人能做什么 |
| [限制](docs/zh-CN/limits.md) | 还不能用的和还没测过的 |
| [开发](docs/zh-CN/development.md) | 从源码构建、代码目录、界面风格 |
| [AGENTS.md](AGENTS.md) | 设计遵循的规则、版本和发布方式（英文） |

## 范围

一个人自用，没有账号和登录。性能和易用性优先。

## 许可

[Apache-2.0](LICENSE)。
