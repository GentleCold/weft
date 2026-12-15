<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**换设备，不换会话。**

一个自用的编程 agent 工作台：Claude Code、Codex 和 Antigravity，在 Windows、macOS、Android 和 iOS（自行签名安装）上驱动。

[English](README.md) | 简体中文

![平台：Windows、macOS、Android、iOS](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android%20%7C%20iOS-88d0f5?style=flat-square&labelColor=1c1c1c)
![技术：Rust、Tauri 2、SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![许可：Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[能做什么](#能做什么) ·
[组成](#组成) ·
[快速开始](#快速开始) ·
[文档](#文档)

</div>

![一个会话：流程图、agent 机器上的图片、公式、这一轮改过的文件，右侧是工作区面板](docs/screenshots/session.png)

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
- 预览 Markdown、公式、图表、PDF、Word、演示文稿、电子表格和静态 HTML。已跟踪的改动在 Git 中查看，未跟踪的改动随步骤显示，结束后按文件汇总。
- 跨机器复制项目时，可一起带上 Weft 会话、附件和能找到的原生会话记录。
- 直接看到 agent 引用的它机器上的图片和文件；发消息时可以附带图片和文件。
- 在每台机器上按 Agent 和模型选择 Bot。本机任意目录都能新建会话，填写分支名才创建独立 Git 工作树。思考强度按会话设置，新会话沿用该 Bot 上次选择的档位。
- 查看工作区：改过的文件、目录树、git 状态和提交、CLI 的技能、插件和命令，以及它会读的说明和记忆文件。
- 在任意机器上新建或重连终端，不依赖会话：shell 留在那台机器上运行，每台设备看到的是同一个。
- 在调用步骤中跟进 Claude Code 和 Codex 的子 Agent 活动。
- 搜索所有会话里说过的话，以及项目里的代码；结果直接打开到那条消息或那一行。
- 接着做在终端里开始的对话：Bot 可以打开它的 CLI 自己保存的会话。

多端之间：

- Bot、会话、状态、未读标记、排队的消息，连同打了一半的草稿，在每台设备上都一样。
- 有人看到了，会话才算已读。
- 你在用哪台设备，就由哪台提醒；都没人用时每台都提醒。本地 Hub 还可把通知转发到推送地址。
- 同步新消息时可以继续阅读已缓存的内容。长会话先显示最近的消息，再在后台补齐历史。离线时排队的消息在机器恢复连接后发出。

每一项的具体行为见 [docs/zh-CN/guide.md](docs/zh-CN/guide.md)。

## 组成

![云端架构，App 通过 TLS 连接 Hub，通过加密隧道连接各台 daemon](docs/design/architecture.png)

| 部分 | 运行位置 | 技术 | 职责 |
| --- | --- | --- | --- |
| Hub | Cloudflare Worker 或本地 `weft-hub` | TypeScript Durable Object 或 Rust 和 SQLite | 管理机器、项目、Bot 和会话索引。云端加密存储元数据，为每台设备签发独立凭据。 |
| Daemon（`weftd`） | 每台跑 agent 的机器 | Rust：tokio、axum、SQLite | 以结构化模式启动 agent CLI，把它们的行为转成会话条目，存储并提供给客户端。 |
| App | Windows、macOS、Android、iOS | Tauri 2 外壳 + SolidJS 客户端 | 把会话实时显示成消息、步骤（思考和工具调用）、diff、计划、提问和权限确认。 |
| 中转（`relay/`） | 你自己的 Cloudflare 账号 | TypeScript：一个 Worker 加一个 Durable Object | 连接同一房间的两个端点，转发加密会话数据。 |

项目和 Bot 分别归属机器。新建项目时会自动补齐缺失的目录。每个 Bot 对应一种 CLI 及其模型和认证设置，会话选择一个项目和一个 Bot。

Hub 只承载控制面。会话内容在客户端和拥有该会话的 daemon 之间直接传输。每个条目都有位置和版本号，客户端重连后只请求自己持有的最新版本之后的变化。

每台机器主动向外连接中转。客户端通过 TLS 连接云端 Hub，通过端到端加密隧道连接 daemon。自动标题、消息、上传文件和供应方密钥不进入云端索引。

## 快速开始

按[云端 Hub 安装说明](docs/zh-CN/setup.md#云端-hub)准备私密 SMTP 文件，指定验证邮箱并安装 [release](../../releases)。在对应版本的源码目录中运行

```sh
cd relay && npm ci
npx wrangler login
npm run hub -- check my-weft /private/mail.json
npm run hub -- init my-weft /private/mail.json
```

在 App 手动输入 Worker 域名和首次邀请，输入邮箱验证码。在设置里复制机器加入命令，到目标机器执行并验证，然后启动 `weftd`。已有本地 Hub 的用户请参阅[备份与迁移](docs/zh-CN/setup.md#备份与恢复空间)。

在 App 里新建项目和 Bot，选择 CLI 账号或本机供应方，设置模型，然后从项目里开始会话。

完整步骤见 [docs/zh-CN/setup.md](docs/zh-CN/setup.md)，每一步后面都有检查方法：下载哪个文件、把程序托管成服务、代理、把外人挡在中转之外、更新，以及各条报错的含义。这份文件也可以直接交给 agent，让它代为安装。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用指南](docs/zh-CN/guide.md) | 会话里能做什么、多端如何保持一致、执行权限 |
| [安装](docs/zh-CN/setup.md) | 安装、配对、托管成服务、更新、排查问题 |
| [网络与安全](docs/zh-CN/security.md) | 哪些内容加密、中转能看到什么、外人能做什么 |
| [限制](docs/zh-CN/limits.md) | 还不能用的和还没测过的 |
| [开发](docs/zh-CN/development.md) | 从源码构建、代码目录、界面风格 |
| [AGENTS.md](AGENTS.md) | 设计遵循的规则、版本和发布方式（英文） |

## 范围

一个人自用，没有账号和登录。性能和易用性优先。

## 许可

[Apache-2.0](LICENSE)。
