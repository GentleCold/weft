# Weft

<img src="docs/design/logo.svg" width="96" alt="Weft logo">

**换设备，不换会话。**

[English](README.md) | 简体中文

一个自用的编程 agent 工作台。Agent（Claude Code、Codex、Antigravity）跑在一台或多台机器上，
Windows、macOS、Android 客户端都能驱动它们，每个客户端看到的 Bot、会话和状态完全一致。

名字的由来：织布机上经线固定不动，纬线（weft）在其间穿梭。这里机器和 agent 留在原地，
你从任意设备在它们之间来回。

## 组成

| 部分 | 运行位置 | 技术 | 职责 |
| --- | --- | --- | --- |
| Hub（`weft-hub`） | 一台常开的机器 | Rust：tokio、axum、SQLite | 机器、Bot、会话、状态和供应地址的唯一事实来源。客户端连上后先收到一份快照，之后收到变更。 |
| Daemon（`weftd`） | 每台跑 agent 的机器 | Rust：tokio、axum、SQLite | 以结构化模式启动 agent CLI，把它们的行为转成会话条目，存储并提供给客户端。 |
| App | Windows、macOS、Android | Tauri 2 外壳 + SolidJS 客户端 | 把会话实时显示成消息、思考、工具卡片、diff、计划和权限确认。 |

Bot = 一台机器 + 一个 CLI + 工作目录和启动参数（模型、权限模式、环境变量）。一个 Bot
下可以有任意多个会话。

Hub 只承载控制面。会话内容在客户端和拥有该会话的 daemon 之间直接传输。每个条目都有
位置和版本号，客户端重连后只请求自己持有的最新版本之后的变化。

架构图见 [docs/design/architecture.png](docs/design/architecture.png)（源文件
`docs/design/architecture.html`）。图中的 relay 计划在 0.2 实现。

## 开始使用

从 [releases](../../releases) 下载服务端二进制和 App，或者从源码构建（见下文）。

1. **Hub。** 在常开的那台机器上：

   ```
   weft-hub
   weft-hub token
   ```

   Hub 监听 7717 端口。`weft-hub token` 打印 daemon 和客户端加入时用的令牌。

2. **Daemon。** 在每台要跑 agent 的机器上：

   ```
   weftd --hub <Hub 主机> --token <令牌>
   ```

   Daemon 监听 7718 端口，并提供它在 `PATH` 里找到的 CLI（`claude`、`codex`、
   `agy`）。Hub 地址和令牌会被记住，之后直接运行 `weftd` 即可。

3. **App。** 打开后填入 Hub 地址和令牌。

4. **供应地址。** 在设置里填模型供应方的地址和密钥。所有 CLI 都会指向它，Hub 会读取
   它的模型列表（`GET /v1/models`），供 Bot 的模型一栏选择。Bot 自己的环境变量优先于
   全局供应地址。

5. **Bot 和会话。** 新建 Bot（机器、CLI、工作目录、模型、权限模式），然后在它下面
   新建会话。

其余选项（监听地址、数据目录、机器的显示名和对外地址）见 `weft-hub --help` 和
`weftd --help`。

### 权限模式

| 模式 | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| 询问 | 编辑和执行命令前询问 | 不受信任的操作都询问，写入限于工作区 | 询问 |
| 自动编辑 | 编辑放行，其余询问 | 按需询问，写入限于工作区 | 编辑放行 |
| 完全放行 | 从不询问 | 从不询问，无沙箱 | 从不询问 |

## 0.1.0 的网络与安全

连接是明文 `ws://`，只靠一个共享令牌保护。只在你信任的网络里运行 Weft，例如
Tailscale 内网或家里的局域网。不要把 7717 和 7718 端口暴露到公网。

令牌以明文保存在 App 的本地存储和 daemon 的 `daemon.json`（仅属主可读）里。Hub 的
数据库里保存着供应方密钥。Relay 和端到端加密计划在 0.2 实现。

## 0.1.0 的限制

- Daemon 重启会中断正在进行的那一轮。会话本身不丢：条目已落盘，下一条消息会恢复
  CLI 自己的会话。
- Claude Code 的提问工具（`AskUserQuestion`）被关闭，App 还没有对应的表单。
- Agent 输出里的图片不显示。
- macOS 版没有公证。安装后执行一次 `xattr -cr /Applications/Weft.app`。
- 仓库 secrets 里没有签名密钥时，每次发布的 Android 包用新密钥签名，无法覆盖安装
  （见 [AGENTS.md](AGENTS.md) 的 Releases 一节）。
- 只有浅色主题。

## 从源码构建

需要稳定版 Rust 和 Node 22 或更新版本。

```
cargo build --release              # target/release 下的 weft-hub 和 weftd
cd app && npm ci
npm run dev                        # 在浏览器里跑客户端，仅用于开发
npx tauri build                    # 当前平台的桌面 App
```

Tauri 外壳需要平台的 WebView 库（[前置条件](https://tauri.app/start/prerequisites/)），
仓库根目录的 `cargo build` 会跳过它。

## 目录

```
crates/proto     协议类型和常量，生成 app/src/proto
crates/common    两个二进制共用的部分：启动、握手、数据库
crates/hub       weft-hub
crates/daemon    weftd：会话、存储、面向客户端的服务、CLI 适配器
app/src          SolidJS 客户端
app/src-tauri    Tauri 2 外壳
docs/design      设计说明、架构图、logo
```

## 界面风格

界面沿用知识库站点的主题：白底、近黑墨色文字、2 px 墨色描边、直角、OKLCH 粉彩色板、
中文优先的无衬线字体。只有可以按下的东西带硬朗的偏移阴影，悬停时抬起、按下时下沉。
系统开启 `prefers-reduced-motion` 时不播放动效。

## 许可

[Apache-2.0](LICENSE)。

## 范围

一个人自用，没有账号和登录。性能和易用性优先，由此得出的规则以及版本、发布方式见
[AGENTS.md](AGENTS.md)。
