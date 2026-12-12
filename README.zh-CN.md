<div align="center">

<img src="docs/design/logo.svg" width="112" alt="Weft logo">

# Weft

**换设备，不换会话。**

一个自用的编程 agent 工作台：Claude Code、Codex 和 Antigravity，在 Windows、macOS、Android 上驱动。

[English](README.md) | 简体中文

![平台：Windows、macOS、Android](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Android-88d0f5?style=flat-square&labelColor=1c1c1c)
![技术：Rust、Tauri 2、SolidJS](https://img.shields.io/badge/built%20with-Rust%20%C2%B7%20Tauri%202%20%C2%B7%20SolidJS-fabfe0?style=flat-square&labelColor=1c1c1c)
![许可：Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-fdedae?style=flat-square&labelColor=1c1c1c)

[会话里能做什么](#会话里能做什么) ·
[多端同步](#多端同步) ·
[组成](#组成) ·
[开始使用](#开始使用) ·
[网络与安全](#网络与安全) ·
[限制](#限制) ·
[从源码构建](#从源码构建)

</div>

![一个会话：流程图、agent 机器上的图片、公式、这一轮改过的文件，右侧是工作区面板的改动页](docs/screenshots/session.png)

Agent 跑在一台或多台机器上。每个客户端看到的 Bot、会话和状态完全一致，所以可以在桌面上开始一个任务，再到手机上接着做。

名字的由来：织布机上经线固定不动，纬线（weft）在其间穿梭。这里机器和 agent 留在原地，你从任意设备在它们之间来回。

## 会话里能做什么

<p align="center">
  <img src="docs/screenshots/question.png" width="41%" alt="Agent 提问，会话有自己的工作树；排队的消息等在输入框上方">
  <img src="docs/screenshots/diff.png" width="41%" alt="这一轮改过的文件的 diff">
  <img src="docs/screenshots/phone.png" width="12.8%" alt="手机上的同一个会话">
</p>

- **排队。** Agent 工作时发出的消息排在输入框上方。这一轮正常结束后，最早的那条自动开始下一轮。排队的消息可以撤回，也可以立即发送（会中断当前这一轮）。一轮失败或被停止后，队列等你处理。
- **提问。** Agent 提问时（Claude Code 的 `AskUserQuestion`、Codex 的用户输入请求），会话里出现表单：选选项，或者自己填。
- **旁问。** `/btw <问题>` 向对话的一份副本提问。回答显示在输入框上方，每台设备都能看到，直到你关掉它；不打断正在进行的这一轮，也不进入对话记录。支持 Claude Code 和 Codex。
- **分叉。** 会话 ⋯ 菜单里的「分叉」会在同一个 Bot 下建一个新会话，开头是当前对话的一份副本。之后两个会话各走各的，谁也不知道对方后来说了什么。分叉出来的会话在同一个目录里工作；原会话有工作树的话，两者共用。支持 Claude Code 和 Codex。
- **回溯。** 你发过的每条消息旁边有一个箭头（鼠标移上去出现，手机上点一下消息出现），点它会话就回到这条消息之前：这条消息和它之后的内容从会话和 CLI 的对话里一起去掉，消息的文字放回输入框。Agent 改过的文件保持原样。支持 Claude Code 和 Codex。
- **侧边的消息条。** 会话里有两条以上你发的消息时，对话左侧出现一列短线，每条消息一根，正在看的那条更长。鼠标移到短线上显示这条消息和回答的开头，点一下跳过去。
- **分屏。** 同一个菜单里的「向右分屏」在会话右边开一栏，接着在列表里点哪个会话，就显示在这一栏里。按住 Ctrl（macOS 上是 ⌘）点列表里的会话，直接在新的一栏里打开。窗口放得下几栏就显示几栏，放不下的先收起来，窗口变宽后再回来；工作区面板跟着你所在的那一栏。分屏布局只属于这台设备。
- **斜杠命令。** 消息如果是 CLI 自己的斜杠命令（如 `/compact`、`/context`），会原样交给 CLI。Claude Code 的输出会显示在会话里。
- **渲染。** Markdown、代码高亮、数学公式（`$..$`、`$$..$$`）和 Mermaid 图。
- **步骤。** 一轮里的思考和工具调用在 Agent 工作时逐条显示；它往下走之后收成一行（如「执行 2 · 编辑 1」，失败的另外计数），点一下再展开。
- **图片和文件。** Agent 用绝对路径引用它机器上的文件时，图片直接显示，其他文件在查看器里打开，可以下载。网络图片只显示成链接。
- **改动。** 文件编辑显示带行号的 diff。每一轮结束后列出这一轮改过的文件。
- **目录和工作树。** 会话默认在 Bot 的目录里开始，也可以另外指定一个目录，创建后不再更换。还可以给会话单独建一个 git 工作树：机器把一个分支检出到仓库的 `.weft/worktrees/` 下，同一个仓库的几个会话可以同时改动、互不干扰。删除会话时，工作树里没有未提交的改动就一并删除，分支上没有未合并的提交也一并删除。
- **工作区面板**（标题栏右侧的按钮）：这个会话改过的文件、Agent 交付的图片和文件、目录树、git 状态和最近提交（可看 diff），以及 CLI 加载的技能和插件。Claude Code 和 Antigravity 的插件、Codex 的技能可以在这里开关。

## 多端同步

- **状态一致。** Bot、会话、状态和未读标记来自 Hub。会话的条目、排队的消息、旁问，以及输入框里打了一半的文字来自它的 daemon。每台设备看到的都一样：在桌面上打了半句话，可以到手机上接着打完。
- **看到才算已读。** 会话的一轮结束、出错，或者在等你回应时，会被标成未读，直到有人看到它。“看到”要同时满足三条：屏幕上是这个会话，窗口在最前面，最近两分钟内碰过这台设备（触摸或按键）。窗口开着但人不在，不算已读。
- **通知。** 由 Hub 决定哪台设备提醒你。你正在用某台设备时，只有这台设备弹通知；如果你正看着这个会话，就不弹。所有设备都没人用时，每台设备都弹。一轮结束后紧接着开始下一条排队消息的，不提醒。
- **推送地址。** 手机系统可能会冻结 App，被冻结的 App 收不到任何消息。在设置里填了推送地址后，所有设备都没人用时，Hub 还会把提醒发到这个地址。格式是 [ntfy](https://ntfy.sh) 的（一个 `POST`，正文是提醒内容，标题放在 `Title` 头里），所以 ntfy 主题的地址可以直接用：在手机的 ntfy App 里订阅这个主题即可。知道主题名的人都能读到提醒，主题名请用一长串随机字符。

## 组成

![架构：App 向 Hub 取状态，向各台 daemon 取会话内容，都经中转](docs/design/architecture.png)

| 部分 | 运行位置 | 技术 | 职责 |
| --- | --- | --- | --- |
| Hub（`weft-hub`） | 一台常开的机器 | Rust：tokio、axum、SQLite | 机器、Bot、会话、状态和供应地址的唯一事实来源。客户端连上后先收到一份快照，之后收到变更。会话需要提醒时，由它决定通知哪台设备。 |
| Daemon（`weftd`） | 每台跑 agent 的机器 | Rust：tokio、axum、SQLite | 以结构化模式启动 agent CLI，把它们的行为转成会话条目，存储并提供给客户端。 |
| App | Windows、macOS、Android | Tauri 2 外壳 + SolidJS 客户端 | 把会话实时显示成消息、步骤（思考和工具调用）、diff、计划、提问和权限确认。 |
| 中转（`relay/`） | 你自己的 Cloudflare 账号 | TypeScript：一个 Worker 加一个 Durable Object | App、Hub 和各台 daemon 碰头的地方。把两条连接接起来，原样转发它们发的内容，自己读不了。 |

Bot = 一台机器 + 一个 CLI + 默认目录和启动参数（模型、权限模式、环境变量）。一个 Bot 下可以有任意多个会话。

Hub 只承载控制面。会话内容在客户端和拥有该会话的 daemon 之间直接传输。每个条目都有位置和版本号，客户端重连后只请求自己持有的最新版本之后的变化。

各部分都不在网络上监听。Hub 和每台 daemon 各保持一条到中转的连接，要找它们的一方（App，或者向 Hub 报到的 daemon）在中转上和它们碰头。设备和机器在哪个网络都可以，只要连得上中转，也不用开放任何端口。经过中转的内容是端到端加密的，密钥中转拿不到。

架构图由 `docs/design/architecture.html` 截图得到。

## 开始使用

从 [releases](../../releases) 下载，或者从源码构建（见下文）。想让 agent 代为安装，把 [docs/agent-setup.md](docs/agent-setup.md) 交给它：步骤相同，是写给 agent 看的，每一步后面都有检查方法。同一个版本的 Hub、daemon 和 App 说同一个协议版本，所以要一起安装、一起升级；协议版本不同的一方会被拒绝，并提示升级。

| 文件 | 内容 | 说明 |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | Hub 和 daemon，Linux x86_64 | 需要 glibc 2.35 或更新（Ubuntu 22.04） |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | Hub 和 daemon，Apple Silicon 的 macOS | macOS 不让运行时，执行 `xattr -c weft-hub weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | Hub 和 daemon，Windows x86_64 | |
| `Weft_…-setup.exe` | App，Windows | 没有签名：SmartScreen 会拦一次，点「更多信息」→「仍要运行」 |
| `Weft_….dmg` | App，Apple Silicon 的 macOS | 没有公证：安装后执行一次 `xattr -cr /Applications/Weft.app` |
| `Weft-…-android-arm64.apk` | App，Android（arm64） | 系统询问时，允许浏览器或文件管理器安装应用 |
| `Weft_….app.tar.gz`、`latest.json` | 已安装的 App 自我更新时用的文件 | 不用手动下载 |

1. **中转。** 只做一次：把 `relay/` 部署到你自己的 Cloudflare 账号。一个人用，免费套餐足够。

   ```
   cd relay && npm ci
   npx wrangler login
   npx wrangler deploy --domain relay.example.com
   ```

   `--domain` 让中转用你托管在 Cloudflare 上的域名。不带它时，`wrangler deploy` 会打印一个 `weft-relay.<你的账号>.workers.dev` 形式的地址，有些网络连不上这类地址。两者都可以作为下面各步里的中转地址。

2. **Hub。** 在常开的那台机器上：

   ```
   weft-hub --relay <中转地址>
   weft-hub token
   ```

   Hub 会记住中转，之后直接运行 `weft-hub` 即可。`weft-hub token` 打印 daemon 加入时用的令牌。

3. **Daemon。** 在每台要跑 agent 的机器上：

   ```
   weftd --relay <中转地址> --token <令牌>
   ```

   Daemon 提供它在 `PATH` 里找到的 CLI（`claude`、`codex`、`agy`）。中转和令牌会被记住，之后直接运行 `weftd` 即可。再加机器时，已配对的 App 里有现成的命令：设置 →「添加机器」会显示填好中转的命令，复制时带上令牌。

4. **App。** 在 Hub 所在的机器上：

   ```
   weft-hub pair
   ```

   它会打印一个配对码，同时给出文字和二维码。用手机 App 扫码，或者把配对码粘贴到 App 里。配对码里带着中转的位置和要在那里找的 Hub，只能让一台设备加入一次，十分钟内有效。已经配对的设备可以给下一台设备生成配对码：设置 →「添加设备」。

5. **供应地址。** 在设置里填模型供应方的地址和密钥。所有 CLI 都会指向它，Hub 会读取它的模型列表（`GET /v1/models`），供 Bot 的模型一栏选择。Bot 自己的环境变量优先于全局供应地址。

6. **Bot 和会话。** 新建 Bot（机器、CLI、工作目录、模型、权限模式），然后在它下面新建会话。Bot 的 ⋯ 菜单可以在别的目录或新的工作树里开会话。新 Bot 会从 16 个头像里分到用得最少的一个，也可以自己选。

7. **通知。** 发出第一条消息时，App 会请求通知权限；设置里也有同一个开关。手机上还要在设置里填一个推送地址（见[多端同步](#多端同步)）。

其余选项（数据目录、机器的显示名、本机监听地址）见 `weft-hub --help` 和 `weftd --help`。

### 保持运行

两个程序都是普通的前台程序，用什么方式托管都可以。用 systemd 的话，在 `~/.config/systemd/user/` 里放两个用户单元：

```ini
# weft-hub.service
[Unit]
Description=Weft hub

[Service]
ExecStart=%h/.local/bin/weft-hub
Restart=on-failure

[Install]
WantedBy=default.target
```

```ini
# weftd.service
[Unit]
Description=Weft daemon

[Service]
# 在能正常使用 CLI 的终端里执行 echo $PATH，把输出填在这里。
Environment=PATH=/home/you/.local/bin:/usr/local/bin:/usr/bin:/bin
ExecStart=%h/.local/bin/weftd
Restart=on-failure

[Install]
WantedBy=default.target
```

```
systemctl --user enable --now weft-hub weftd
loginctl enable-linger "$USER"     # 退出登录后也继续运行
```

Daemon 启动时在自己的 `PATH` 里找 CLI，它启动的 CLI 继承它的环境。服务拿不到你的 shell 里的 `PATH`，所以要在单元里写明。启用单元之前，先手动各运行一次 `weft-hub --relay …` 和 `weftd --relay … --token …`，让它们记住中转和令牌。要经过代理才能连上中转的机器，两个单元里还要加一行 `Environment=HTTPS_PROXY=http://host:port`（见[网络与安全](#网络与安全)）。

### 更新

有设备连上来时，Hub 会去 GitHub 问一次最新版本是多少（最多每小时一次），再告诉各个 App。App、Hub 或某台机器的版本落后时，设置按钮上会多一个点，设置里写着该怎么做：

- **Windows 和 macOS App**：点「更新并重启」，App 下载新版本、校验签名、安装，然后自己重新启动。下载会用系统的代理设置。
- **Android App**：点「下载安装包」，浏览器打开新的 APK，系统覆盖安装，配对和设置都保留。
- **Hub 和 daemon**：在它们所在的机器上运行 `weft-hub update`（只装了 daemon 的机器运行 `weftd update`）。它把自己所在目录里的 Weft 程序换成最新版本，替换之前会先确认新程序在这台机器上能启动。换完要重启：`systemctl --user restart weft-hub weftd`。

没有哪一端会不经你同意自己更新：重启 daemon 会中断正在跑的那一轮，App 也不该在你用着的时候关掉。Hub 的查询和 `update` 命令同连接中转一样走 `HTTPS_PROXY`。Hub 连不上 GitHub 时，不会提示任何版本信息。

### 权限模式

| 模式 | Claude Code | Codex | Antigravity |
| --- | --- | --- | --- |
| 询问 | 编辑和执行命令前询问 | 不受信任的操作都询问，写入限于工作区 | 询问 |
| 自动编辑 | 编辑放行，其余询问 | 按需询问，写入限于工作区 | 编辑放行 |
| 完全放行 | 从不询问 | 从不询问，无沙箱 | 从不询问 |

新建 Bot 默认是完全放行，这样会话不会卡在没人看到的确认上。

## 网络与安全

Hub 和 daemon 只在本机监听（`127.0.0.1` 的 7717 和 7718 端口）。每一条连接都是穿过中转的隧道，端到端加密（Noise `NNpsk0`，X25519、ChaCha20-Poly1305、SHA-256）。密钥来自令牌；设备配对时来自配对码里的密钥。握手里还写明了隧道要通向哪个节点。拿不出密钥的隧道，或者被引到另一个节点的隧道，都会被拒绝。

中转没有密钥，也不存任何东西。它能看到的是：连上来的 IP 地址、房间名（由令牌算出）、房间里各节点的名字，以及它们发送的时间和数据量。运行中转的人可以掐断连接，读不到也伪造不了任何内容。

Hub 和 daemon 直接连中转；环境变量里指定了 HTTP 代理时走代理：`HTTPS_PROXY=http://host:port`。`ALL_PROXY` 同样有效，`NO_PROXY` 列出要直连的主机。它们向代理要的是一条通往中转的隧道，所以代理能看到的只有中转的地址和中转本来就能看到的东西。不支持 SOCKS 代理。Daemon 启动的 CLI 会继承这些变量：想让它们直连的主机，写进 `NO_PROXY`。

只有持有令牌的一方才能在房间里监听：中转要求出示一个由令牌算出的密钥，并拿它和房间名核对。配对码里带的是房间名，不是这个密钥，所以见过配对码的人顶替不了 Hub 或某台机器。

外人能做的是把中转的额度耗光。知道中转地址的人都可以向它发起连接，每一条都算进 Cloudflare 套餐的每日额度；免费套餐的额度用完后，中转会拒绝连接，直到第二天（UTC）。每个节点最多留 32 个还没出示密钥的来访者，来了新的就丢掉最早的，所以只要中转还在应答，这种洪泛不会把你自己挡在外面。真遇到了，就在 Cloudflare 里给这个域名加一条限速规则。

所有设备和机器共用一个令牌，没办法只收回某一台设备的。设备丢了，就执行 `weft-hub token --new` 并重启 Hub：手里还是旧令牌的一律连不上。然后每台 daemon 重新加入（`weftd --token <新令牌>`），每台设备重新配对。

在别人也能登录的机器上，本机端口对他们是开着的，`127.0.0.1` 上的其他服务也一样。两个端口仍然要令牌才能用。

兑换配对码的设备会拿到令牌。配对码在用掉或过期之前，不要把它和它的二维码给别人看。

令牌以明文保存在 App 的本地存储和 daemon 的 `daemon.json`（仅属主可读）里。Hub 的数据库里保存着供应方密钥和推送地址。

提醒里带有会话标题（第一条消息的开头）和 Bot 的名字。填了推送地址后，这两项会离开你的网络发给推送服务，会话的其他内容不会。

## 限制

- 一切都依赖中转。Cloudflare 或者去它的路不通时，什么都连不上，同一台机器上的两个部分之间也一样。会话在各自的机器上照常跑，连接恢复后重新显示。
- 每一帧都要绕经最近的 Cloudflare 节点，同一台机器上的 Hub 和 daemon 之间也是。
- 部署后的中转目前跑过的组合是：Linux 上的 Hub 和 daemon，加浏览器里的客户端。它给每条消息增加多少延迟没有测过，Windows、macOS、Android 的 App 经过它的情况也没有测过。
- App 连中转时不读系统的代理设置。它所在的设备要能直接连上中转，或者用接管全部流量的代理（VPN 或 TUN 模式）。
- 桌面 App 的自我更新还没有在真实的 Windows 和 macOS 机器上跑过，这两个系统上的 `update` 命令也没有；Linux 上的 `update` 是对着一个替身发布服务器跑通的。Android App 不能自己安装新版本。
- Daemon 重启会中断正在进行的那一轮。会话本身不丢：条目已落盘，下一条消息会恢复 CLI 自己的会话。
- Antigravity（ACP）没有提问、旁问、分叉和回溯，也收不到“如何交付文件”的说明。
- 会话正在进行一轮时不能分叉，它所在的机器离线时也不能。如果一个会话的每一轮都是在旧版本上跑的，它的分叉拿到的是“分叉收到第一条消息时”CLI 里的对话。
- 回溯不会还原 agent 对文件的改动。会话正在进行一轮时不能回溯；在旧版本上发的消息也回溯不到，因为当时没有记下对话所在的位置。
- 只有手机 App 能扫二维码，桌面端只能输入配对码。
- 各栏等宽，不能拖动调整。手机上只显示一栏，也没有侧边的消息条。
- 发消息时还不能附带图片或文件。
- 删除会话时那台机器的 daemon 没在运行的话，会话的工作树会留在磁盘上。
- 超过 8 MiB 的文件不会传到客户端。
- Android 上的 App 被系统冻结后不再保持连接，所以手机上要靠推送地址收提醒。推送只支持 ntfy 的格式。
- Windows 和 macOS 上的通知点击后不会打开对应的会话；会话在别的设备上已读后，通知也不会自动消失。
- Hub 和 daemon 目前只在 Linux 上实际跑过。它们的 macOS 和 Windows 构建，以及 daemon 在这两个系统上启动 CLI 的部分，都没有测过。
- macOS 版没有公证，Windows 安装包没有签名（见[开始使用](#开始使用)）。没有 Intel Mac 的构建。
- 仓库 secrets 里没有签名密钥时，每次发布的 Android 包用新密钥签名，无法覆盖安装（见 [AGENTS.md](AGENTS.md) 的 Releases 一节）。
- 只有浅色主题，界面文字只有中文。

## 从源码构建

需要稳定版 Rust 和 Node 22 或更新版本。

```
cargo build --release              # target/release 下的 weft-hub 和 weftd
cd app && npm ci
npm run dev                        # 在浏览器里跑客户端，仅用于开发
npx tauri build                    # 当前平台的桌面 App
cd ../relay && npm ci
npx wrangler dev                   # 在本机跑中转，仅用于开发
```

Tauri 外壳需要平台的 WebView 库（[前置条件](https://tauri.app/start/prerequisites/)），仓库根目录的 `cargo build` 会跳过它。

## 目录

```
crates/proto     协议类型和常量，生成 app/src/proto
crates/common    两个二进制共用的部分：启动、经中转的隧道、隧道落到的本机监听、版本发布、数据库
crates/hub       weft-hub：状态、存储、面向各端的服务
crates/daemon    weftd：会话、存储、面向客户端的服务、工作区查询、CLI 适配器
app/src          SolidJS 客户端：lib（无状态）、state（各个 store）、views、styles（每屏一个文件）
app/src-tauri    Tauri 2 外壳
relay            中转，一个 Cloudflare Worker
docs/agent-setup.md  写给 agent 的安装步骤
docs/design      架构图及其源文件、logo
docs/screenshots README 用的截图
```

## 界面风格

界面沿用知识库站点的主题：白底、近黑墨色文字、2 px 墨色描边、直角、OKLCH 粉彩色板、中文优先的无衬线字体。只有可以按下的东西带硬朗的偏移阴影，悬停时抬起、按下时下沉。系统开启 `prefers-reduced-motion` 时不播放动效。

代码、命令、路径、分支和模型 id 用 [JetBrains Mono](https://www.jetbrains.com/lp/mono/)（OFL-1.1）显示，字体随应用打包，所以在每台设备上都一样，不用连字。Bot 的头像是 16 块图案砖之一，颜色取自色板。

## 许可

[Apache-2.0](LICENSE)。

## 范围

一个人自用，没有账号和登录。性能和易用性优先，由此得出的规则以及版本、发布方式见 [AGENTS.md](AGENTS.md)。
