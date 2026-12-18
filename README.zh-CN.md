<div align="center">

<img src="docs/design/logo.svg" width="96" alt="Weft">

# Weft

**Weft — Weave your thoughts into something real.**

把零散的想法、讨论、知识与实践，编织成真正的成果。

为 Claude Code、Codex 和 Antigravity 打造的个人工作台。<br>
Windows · macOS · Android · iOS（自行签名）

[English](README.md) | 简体中文

[开始使用](docs/zh-CN/setup.md) · [使用指南](docs/zh-CN/guide.md) · [下载](../../releases) · [安全](docs/zh-CN/security.md)

</div>

![话题与项目文件并排显示](docs/screenshots/session.png)

## 为什么叫 Weft

织布机上，经线固定不动，纬线（weft）在其间穿梭。在 Weft 里，机器和 Agent 留在原地，你从任意设备在它们之间来回。

工作和知识也可以这样组织。一条话题围绕一个问题展开，讨论、查证和实践沿着它交织。比如，你在手机上问一个测试为什么失败，回到电脑前跳到函数定义，选中几行代码发给 Agent，接着审阅修复。最后把原因和解法收进笔记，下一条话题就能直接引用。

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="Agent 提问和排队中的消息">
  <img src="docs/screenshots/diff.png" width="41%" alt="在会话旁边审查 Git 补丁">
  <img src="docs/screenshots/phone.png" width="11.8%" alt="手机上的会话">
</p>

- **探究问题**　选段追问，把值得尝试的方案分叉，或用 `@` 关联其他话题，跨机器读取和派发消息。
- **跨机工作**　在 Mac 的话题里[执行 Linux 命令](docs/zh-CN/guide.md#在另一台机器上工作)，也可以在目标机器上创建话题。手机和桌面端都能查看结果、停止运行中的任务。

- **开发与审阅**　在项目目录或 Git 工作树里实践。逐个文件审阅分支，下次只看上次审阅后的改动。
- **留下知识**　把原文、代码和图片整理成有版本的笔记，通过话题引用查阅笔记，或者选定一个版本连同图片一起归档。
- **接着做**　插入消息、排队跟进，或[在一个话题完成后唤醒另一个](docs/zh-CN/guide.md#定时唤醒)。重新打开时先读本机加密缓存，后台同步变化。往上翻时再从机器读取更早的消息。

## 数据放在哪里

![客户端和机器通过 Hub 同步状态，经中转服务传输端到端加密的消息](docs/design/architecture.zh-CN.png)

| 组件 | 职责 |
| --- | --- |
| 客户端 | 在本机加密保存缓存和备份。唯一的可信客户端签署设备加入和撤销决定。 |
| 机器 · `weftd` | 运行 Claude Code、Codex 或 Antigravity，连接选定的模型供应商。项目文件、凭据、Weft 会话、CLI 原生历史和附件保存在机器上。 |
| Cloudflare Worker | Hub 校验设备签名，加密保存项目、话题和状态索引。中转服务转发消息和文件，无法读取正文。 |

## 开始使用

1. 按[安装说明](docs/zh-CN/setup.md#云端-hub)部署 Worker 和 WAF 规则，源码与[下载版本](../../releases)保持一致。
2. 在客户端填写 Worker 域名。用一台打算长期保留的设备接受首次邀请，只有这台可信客户端能批准其他设备加入。
3. 从客户端邀请机器，在机器上运行 `weftd` 并核对六位数字。登录 CLI 账号或添加供应商。在通用目录或项目下打开话题，选择模型。

Weft 供个人使用。每台获准加入的客户端都能广泛操作机器。配对前请先了解[信任关系和备份内容](docs/zh-CN/security.md)。准备在其他设备恢复时，请单独保管恢复密钥。

[使用指南](docs/zh-CN/guide.md) · [安装与更新](docs/zh-CN/setup.md) · [限制](docs/zh-CN/limits.md) · [开发](docs/zh-CN/development.md) · [协作约定](AGENTS.md) · [Apache-2.0](LICENSE)
