# 安装 Weft

这里每一步后面都有检查方法，人和 agent 都可以照着做。如果你是 agent，用户让你来安装 Weft，请先读[如果你是 agent](#如果你是-agent)。

## 云端 Hub

准备一个新的 Worker 名称和支持隐式 TLS、AUTH PLAIN 的 SMTP 账号。Worker 同时运行 Hub 和中转。只需在运行 Agent 的机器上启动 daemon，无需本地 Hub、共享令牌或开放入站端口。使用对应版本的源码和 Node 22 以上版本。

在仓库以外准备仅部署用户可读的 JSON 文件，也可用同名环境变量。

```json
{
  "SMTP_HOST": "smtp.example.com",
  "SMTP_PORT": "465",
  "SMTP_USER": "sender@example.com",
  "SMTP_PASSWORD": "<app-password>",
  "SMTP_FROM": "sender@example.com",
  "WEFT_VERIFY_EMAIL": "owner@example.com"
}
```

```sh
cd relay
npm ci
npx wrangler login
npx wrangler whoami
npm run hub -- check my-weft /private/mail.json
npm run hub -- init my-weft /private/mail.json
```

1. 部署前核对账号。`check` 在本地构建并检查必需的绑定，不发邮件。`init` 要求使用未占用的名称，生成随机加密密钥和首次邀请。Wrangler 会显示 Worker 域名。首次邀请文件保存在 `relay/.wrangler/`，不要记录到日志或提交到仓库。
2. 在 App 手动输入 Worker 域名，粘贴邀请，再输入邮箱收到的八位验证码。用完删除邀请文件。首次配对前可以运行 `npm run hub -- invite my-weft` 重新生成首次邀请。成功配对后，从 App 邀请新设备。配对码从签发起十分钟内有效，邮箱验证码五分钟有效。首台设备保存凭据并连接后激活。如果这一步失败，可以重新签发邀请并配对。
3. 在机器设置复制加入命令，到目标机器执行并输入邮箱验证码。然后在相同数据目录下直接运行 `weftd`，不再传凭据。确认机器在线并能列出目录。在「连接与更新」中可单独撤销设备或限制机器间传输。
4. 使用 `npm run hub -- update my-weft` 升级代码，使用 `npm run hub -- mail my-weft /private/mail.json` 更换邮件配置，未更新的密钥绑定会保留。已有数据时切勿替换 `HUB_KEY`。更换账号参见[备份与恢复空间](#备份与恢复空间)。云端 Hub 向已连接的客户端发通知，不使用本地 Hub 的推送地址和单房间防火墙规则。

## 本地 Hub 与中转

下列编号步骤只适用于自托管 Rust Hub。旧部署仍由配对设备共用令牌。迁移到 Worker 时，请先升级本地 Hub、daemon 和客户端再导出备份。

## 要装的东西

| 部分 | 运行位置 | 做几次 |
| --- | --- | --- |
| 中转 | 你的 Cloudflare 账号 | 一次 |
| Hub（`weft-hub`） | 一台常开的机器 | 一次 |
| Daemon（`weftd`） | 每台跑 agent 的机器 | 每台机器一次 |
| App | 你的 Windows、macOS、Android 和 iOS 设备 | 每台设备一次 |

Hub、daemon 和 App 之间只经过中转相连。它们都不在网络上监听，所以不用开放端口，也不用加防火墙规则。每台机器都要能连到中转的 443 端口：直连，或者经过 HTTP 代理（见第 3 步）。

同一个版本的 Hub、daemon 和 App 说同一个协议版本，所以要一起安装、一起升级；协议版本不同的一方会被拒绝，并提示升级。

## 下载

在 [releases](../../../../releases) 里：

| 文件 | 内容 | 说明 |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | Hub 和 daemon，Linux x86_64 | 需要 glibc 2.35 或更新（Ubuntu 22.04） |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | Hub 和 daemon，Apple Silicon 的 macOS | macOS 不让运行时，执行 `xattr -c weft-hub weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | Hub 和 daemon，Windows x86_64 | |
| `Weft_…-setup.exe` | App，Windows | 没有签名：SmartScreen 会拦一次，点「更多信息」→「仍要运行」 |
| `Weft_….dmg` | App，Apple Silicon 的 macOS | 没有公证：安装后执行一次 `xattr -cr /Applications/Weft.app` |
| `Weft-…-android-arm64.apk` | App，Android（arm64） | 系统询问时，允许浏览器或文件管理器安装应用 |
| `Weft-…-ios-arm64-unsigned.ipa` | App，iPhone 或 iPad（arm64） | 先用自己的 Apple 签名和描述文件签名再安装，不适用于模拟器 |
| `Weft_….app.tar.gz`、`latest.json` | 已安装的 App 自我更新时用的文件 | 不用手动下载 |

## 1. 中转

每个用户只做一次。已经有中转的话跳过这一步。

需要 Node 22 或更新版本，以及这个版本的源码。在哪台机器上做都可以，不必是 Hub 所在的机器。一个人用，Cloudflare 的免费套餐足够。

```
gh repo clone <owner>/weft -- --depth 1 --branch v<版本>
cd weft/relay && npm ci
npx wrangler login
npx wrangler deploy --domain relay.example.com
```

- `npx wrangler login` 会打开浏览器。通过 SSH 或在容器里操作时，改用 `npx wrangler login --device`，再打开它打印的地址。
- `--domain` 让中转用你托管在 Cloudflare 上的域名。不带它时，得到的是 `weft-relay.<账号>.workers.dev` 形式的地址：有些网络连不上这类地址，也加不了围栏（第 8 步）。
- **检查**：`curl -s https://<中转地址>/` 打印 `weft relay`。

下面各步里的中转地址只写主机名，例如 `relay.example.com`。

## 2. 程序

把这台机器对应的服务端压缩包（见[下载](#下载)）解到一个单独的目录里，再把这个目录加进 `PATH`：

```
gh release download --repo <owner>/weft --pattern 'weft-server-*-x86_64-unknown-linux-gnu.tar.gz'
mkdir -p ~/weft
tar -xzf weft-server-*.tar.gz --strip-components=1 -C ~/weft
echo 'export PATH="$HOME/weft:$PATH"' >> ~/.profile && . ~/.profile
```

- 两个程序写的所有东西都放在自己旁边的 `data/` 里，所以 `~/weft` 就是整个安装（见 [Weft 的文件放在哪里](#weft-的文件放在哪里)）。
- 其他类型的机器，或者 glibc 更旧的系统，从源码构建：装好稳定版 Rust，在仓库根目录执行 `cargo build --release`（见 [development.md](development.md)）。
- **检查**：`weft-hub --version` 和 `weftd --version` 打印这个版本的版本号。

## 3. Hub

在常开的那台机器上：

```
weft-hub --relay <中转地址>
```

Hub 会记住中转，之后直接运行 `weft-hub` 即可。

- **要走代理时。** 如果 `curl -s https://<中转地址>/` 只有经过代理才通，启动 Hub 和 daemon 时在环境变量里指定这个代理：`HTTPS_PROXY=http://host:port`。必须是 HTTP 代理，不支持 SOCKS。日志里会出现 `going to the relay through the proxy at host:port`。Daemon 启动的 CLI 会继承这个变量：模型供应方需要直连的话，把它的主机名写进 `NO_PROXY`。
- **检查**：日志里有一行来自 `weft_common::relay` 的 `listening in the relay at wss://<中转地址>`，之后没有 `relay link lost`。`curl -s http://127.0.0.1:7717/health` 打印 `ok`。

## 4. Daemon

在每台要跑 agent 的机器上。Hub 所在的机器：

```
weftd --relay <中转地址> --token "$(weft-hub token)"
```

其他机器，用 Hub 所在机器上 `weft-hub token` 打印的令牌：

```
weftd --relay <中转地址> --token <令牌>
```

中转和令牌会被记住，之后直接运行 `weftd` 即可。再加机器时，已配对的 App 里有现成的命令：设置 →「添加机器」会显示填好中转的命令，复制时带上令牌。

- Daemon 提供它在 `PATH` 里找到的 CLI：`claude`、`codex`、`agy`。启动它时要用能正常使用这些 CLI 的那个 shell 的 `PATH`。日志里出现 `none of claude, codex, agy is on PATH` 的话，先解决这个问题。
- **检查**：日志里有 `connected to the hub (weft <版本>)`。`curl -s http://127.0.0.1:7718/health` 打印 `ok`。

其余选项（数据目录、机器的显示名、本机监听地址）见 `weft-hub --help` 和 `weftd --help`。

## 5. 保持运行

两个程序都是普通的前台程序，用什么方式托管都可以。先手动各运行一次（第 3、4 步），让它们记住中转和令牌，之后托管程序不带参数启动它们。

用 systemd 的话，在 `~/.config/systemd/user/` 里放两个用户单元：

```ini
# weft-hub.service
[Unit]
Description=Weft hub

[Service]
ExecStart=%h/weft/weft-hub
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
ExecStart=%h/weft/weftd
Restart=on-failure

[Install]
WantedBy=default.target
```

```
systemctl --user enable --now weft-hub weftd
loginctl enable-linger "$USER"     # 退出登录后也继续运行
```

- Daemon 启动时在自己的 `PATH` 里找 CLI，它启动的 CLI 继承它的环境。服务拿不到你的 shell 里的 `PATH`，所以要在单元里写明。
- 要走代理的机器，两个单元里都要加 `Environment=HTTPS_PROXY=http://host:port`；设了 `NO_PROXY` 的话，daemon 的单元里也要加上。
- 启用单元之前，先停掉手动启动的那两个。
- **检查**：`systemctl --user is-active weft-hub weftd` 打印两行 `active`，`journalctl --user -u weftd -n 20` 里有 `connected to the hub`。

## 6. App

从 release 页面安装 App（见[下载](#下载)）。打开 App 后，在 Hub 所在的机器上运行：

```
weft-hub pair
```

先在 App 里手动输入 Worker 域名，例如 `relay.example.com`，再用手机扫码，或者粘贴 `Pairing code:` 后面的配对码。域名与配对码不匹配时，App 不会发起连接。配对码十分钟内有效，只能使用一次。已配对的设备可以在「设置 → 添加设备」生成新的配对码。已保存的 Hub 重连时无需重新输入域名。

- **检查**：App 的设置里，第 4 步的机器显示为在线。

## 7. 在 App 里

1. **模型供应方。** 在「设置 → 模型」选择机器，添加供应方名称、HTTPS 地址和密钥，点「读取模型列表」测试连接。需要经过其他机器访问时，在出口机器上也添加相同的地址，密钥只需在运行 Bot 的机器上设置。已有 Bot 可以继续使用原配置。
2. **项目、Bot 和会话。** 在机器下添加目录和 Bot。填写绝对路径或以 `~/` 开头的路径，保存时会在目标机器上自动补齐缺失的各级目录。已有目录的内容不变。为 Bot 选择 Agent、模型和官方账号或本机供应方。从该机器的任意目录新建会话，分支留空直接使用原目录，在消息框下选择思考强度。
3. **通知。** 发出第一条消息时，App 会请求通知权限；设置里也有同一个开关。手机上还要在设置里填一个推送地址（见[使用指南](guide.md#多端同步)）。

## 8. 给中转加围栏（可选）

知道中转地址的人都可以向它发请求，每一个都算进 Cloudflare 套餐的每日额度（见 [security.md](security.md)）。中转用的是你自己的域名时，在 Cloudflare 里加一条规则，就能让没有写明你这个 Hub 的房间名的请求在到达中转之前被拒绝。

1. 在 Hub 所在的机器上打印规则的表达式：

   ```
   weft-hub fence
   ```

   它打印一行，形如：`(lower(http.host) eq "relay.example.com" and not starts_with(http.request.uri.path, "/<房间名>/"))`

2. 在 Cloudflare 控制台里打开这个域名，依次进入 Security → Security rules → Create rule → Custom rules。（旧版控制台是 Security → WAF → Custom rules → Create rule。）
3. 给规则起个名字，点表达式预览旁边的“Edit expression”，把那一行粘贴进去。在“Then take action”下面选 Block，然后点 Deploy。

- **检查**：`curl -s -o /dev/null -w '%{http_code}\n' https://<中转地址>/` 打印 `403`。加了规则之后 Hub 的日志里没有新的 `relay link lost`，App 仍然连得上。
- 房间名由令牌算出。执行过 `weft-hub token --new` 之后，要把 `weft-hub fence` 新打印的表达式换进规则里。留着旧令牌的规则会把所有连接都拦掉，这时 Hub 的日志里是 `the relay refused this hub's room`。
- 想撤销的话，停用或删除这条规则即可。
- 免费套餐可以有五条自定义规则，这是其中一条。`workers.dev` 地址的中转加不了规则。

## 备份与恢复空间

1. 让每台机器上线，等会话结束、草稿同步，暂停其他设备的操作和 CLI 直接写入。在「设置 → 连接与更新」选择「加密备份」。使用至少 12 个字符的独立口令，另行妥善保管。口令无法重置。
2. 保持 App 打开，核对保存路径和原生会话缺失提示。将生成的 `.weft` 文件另存到其他设备。客户端保留最近五份成功的备份。每台机器包含索引、Weft 会话、草稿、队列、关联的上传文件、供应方配置和能找到的原生会话。请单独保存项目目录、工作树、CLI 配置和账号登录信息，核对自定义 CLI 目录。
3. 更换机器或 Cloudflare 账号时，重新配对客户端和空白 daemon，按原路径准备工作目录。点「恢复」，打开可信备份，解锁后选择来源空间和刚配对的目标机器。逐台恢复，检查原生会话，按需重新登录各 CLI。针对 Bot 自定义的 `CODEX_HOME` 和 `CLAUDE_CONFIG_DIR` 会映射到 daemon 数据目录内的 `restored-homes/`，请另行恢复对应的 CLI 配置。运行 Agent 前重新核对项目权限。
   在同一云端 Hub 换机时，先撤销原机器的授权，再选它作为替换对象。项目、Bot 和会话的标识集合必须分别完全匹配。如果索引已变化，请另用独立 Hub 恢复旧快照，以保留后来的记录。
4. 如果机器数据已恢复但 Hub 未确认登记，核对目标后选择「仅恢复索引」重试。目标数据库最近五条导出或恢复记录中必须有与备份匹配的记录，且导出或恢复时已落盘的会话仍须存在。会话缺失时请在空机器上完整恢复。核对消息、附件、Bot、回收站并完成新一轮对话后再停旧服务。保留旧数据和匹配的程序以便回滚。

云端每个部署使用一个 Durable Object。已移除本地主从复制和明文快照创建。自托管 Hub 保留 `verify` 和 `restore`，可读取相同协议版本的可信旧快照。请像保护凭据一样保护旧文件，禁止两个实例同时使用同一旧身份提供服务。

## 更新

**使用本地主从复制的用户升级 0.1.7 前**，先停止复制、禁用备用实例自启动，并保存两端数据目录和旧程序。迁移只使用主实例。本版已移除备用实例命令和明文快照创建功能。核对恢复结果之前，备用实例保留原版本。协议仍为 5。导出到 Worker 之前请先升级客户端、daemon 和本地 Hub。

**0.1.6 使用协议 5，与 0.1.5 不兼容。** 先结束运行中的任务，备份各端数据目录，再一起升级 App、各台 daemon 和 Hub。保留旧版程序和对应的数据副本以备回退。没有备份命令的旧版 Hub 应停机后再复制数据目录。

从 0.1.6 起，可在「连接与更新」安装带签名的服务端更新。先升级空闲机器，再升级 Hub。Agent CLI 单独管理，可以手动检查，也可以按机器为支持的 CLI 开启每日检查和自动更新。

有设备连上来时，Hub 会去 GitHub 问一次最新版本是多少（最多每天一次），再告诉各个 App。App、Hub 或某台机器的版本落后时，设置按钮上会多一个点，设置里写着该怎么做：

- **Windows 和 macOS App**：点「更新并重启」，App 下载新版本、校验签名、安装，然后自己重新启动。下载会用系统的代理设置。
- **Android App**：点「下载安装包」，浏览器打开新的 APK，系统覆盖安装，配对和设置都保留。
- **iOS App**：点「打开发布页」，下载未签名 IPA，沿用原来签名的身份和应用标识重新签名。未签名的包不能直接安装，尚未在真机上验证。
- **Hub 和 daemon**：在它们所在的机器上运行

  ```
  weft-hub update      # 只装了 daemon 的机器运行 weftd update
  systemctl --user restart weft-hub weftd
  ```

  `update` 把自己所在目录里的 Weft 程序换成最新版本，替换之前会先确认新程序在这台机器上能启动。设置了 `HTTPS_PROXY` 时它走代理。

没有哪一端会不经你同意自己更新：重启 daemon 会中断正在跑的那一轮，App 也不该在你用着的时候关掉。Hub 连不上 GitHub 时，不会提示任何版本信息。

App 比 Hub 旧到连不上时，进不了设置：Hub 会拒绝它，App 的第一个页面写着原因，并给出同样的更新入口。这要求 Hub 和 App 都不早于 0.1.5；更早的 App 要从发布页重新安装。

- **检查**：`weft-hub --version` 和 `weftd --version` 打印新版本号，重启后日志里也是新版本（`connected to the hub (weft <版本>)`）。
- 发布说明里写了中转有改动时，重新部署中转。
- 用不了 `update` 的情况（这类机器没有发布构建，或者当前版本早于 0.1.2），按第 2 步手动安装新版本。

## Weft 的文件放在哪里

| 内容 | 位置 |
| --- | --- |
| Hub 和 daemon：数据库、令牌、发给会话的附件 | 两个程序旁边的 `data/` |
| Windows App：配对、设置、设备上保存的会话、WebView 的缓存 | App 安装文件夹里的 `data\` |
| macOS App：同上 | `~/Library` 下（`WebKit` 和 `Caches` 里各有一个 `app.weft.client`），由系统的 WebView 决定 |
| Android App：同上 | App 自己的存储，在系统设置里可以清除 |
| 给会话建的 worktree | 项目仓库里的 `.weft/worktrees/` |

- `--data-dir`（或 `WEFT_DATA_DIR`）可以给 Hub 和 daemon 另指一个目录。
- 三种情况下 Hub 和 daemon 改用用户数据目录下的 `weft`（`~/.local/share/weft`、`~/Library/Application Support/weft`、`%APPDATA%\weft`）：0.1.3 之前的安装已经把文件放在那里；程序放在和别的程序共用的 `bin` 目录里；程序所在的目录不可写。
- 想把 0.1.3 之前的安装收进一个目录，先停掉两个程序，然后：

  ```
  mkdir -p ~/weft
  mv ~/.local/bin/weft-hub ~/.local/bin/weftd ~/weft/
  mv ~/.local/share/weft ~/weft/data
  ```

  再把 `PATH` 和单元文件里的 `ExecStart` 改成 `~/weft`，重新启动两个程序。
- Windows App 在 0.1.3 第一次启动时，会把之前版本放在 `%LOCALAPPDATA%\app.weft.client` 里的内容搬进自己的文件夹。给所有用户安装的 App 不能写自己的文件夹，继续用原来的位置。卸载时不勾选“删除应用数据”，`data` 会留下。
- 各个 CLI 的会话和设置还放在它们原本的位置。

## 出问题时

`curl -s -o /dev/null -w '%{http_code}\n' https://<中转地址>/` 可以看出这台机器连不连得上中转：它打印 `200`，中转加了围栏时打印 `403`。

| 提示 | 含义 | 怎么办 |
| --- | --- | --- |
| `this hub has no relay yet` | Hub 从来没有带 `--relay` 启动过 | 带 `--relay <中转地址>` 启动一次 |
| `first run: pass --relay … and --token …` | Daemon 还没有中转地址或令牌 | 两个都给一次 |
| `cannot reach the relay`、`the relay did not answer` | 这台机器连不上中转 | 用上面的 `curl` 试一下；修网络或地址，只有走代理才通的话设置 `HTTPS_PROXY` |
| `cannot reach the proxy at …`、`the proxy at … refused the tunnel` | `HTTPS_PROXY` 里的代理没开，或者不放行这条连接 | 上面的 `curl` 加上 `-x http://host:port` 试一下；修代理或这个变量 |
| `… is not an http:// proxy; it is left out` | 变量里写的是 SOCKS 代理 | 换成代理的 HTTP 端口 |
| `the other end is not listening in the relay` | Hub 没在运行、用的是另一个中转，或者令牌和这台 daemon 的不一样 | 看 Hub 的日志；对一下两边的中转地址；令牌换过的话，运行一次 `weftd --token <令牌>` |
| `the relay refused this hub's room` | Cloudflare 的规则拦住了这个房间：围栏是按另一个令牌做的 | 把 `weft-hub fence` 打印的表达式换进规则里（第 8 步） |
| `protocol mismatch … upgrade the older side` | 混用了两个版本 | 所有地方装同一个版本 |
| 一轮失败，报 `Weft: this machine's model requests leave through the machine …, and that did not work: …` | 被选作出口的机器离线、它的 weftd 是有这个功能之前的版本，或者它自己也连不上供应方 | 在那台机器上启动或更新 weftd，并从那里检查供应方；或者在设置的“机器”里换一个出口 |
| 终端一直停在“正在连接” | 机器离线，或者它的 weftd 是有终端之前的版本 | 在那台机器上启动或更新 weftd |
| App 提示配对码用过了或已过期 | 配对码只能用一次，十分钟内有效 | 再运行一次 `weft-hub pair` |
| `cannot learn which release is the newest`、`cannot download …` | 这台机器连不上 github.com，或者最新版本早于有 `update` 的版本 | 试 `curl -sI https://github.com`；只有走代理才通的话设置 `HTTPS_PROXY`；否则手动安装（第 2 步） |
| `the release's … does not start on this machine` | 发布构建需要比这台机器更新的系统（glibc），什么都没有替换 | 从源码构建新版本（第 2 步） |

设备丢了的话：先停 Hub，执行 `weft-hub token --new`，启动 Hub，在每台 daemon 的机器上运行一次 `weftd --token <新令牌>`，每台设备重新配对；加过围栏的话还要更新规则（第 8 步）。

## 如果你是 agent

用户让你在这台机器上安装 Weft。做上面适用的步骤，每一步做完都跑它的检查，然后报告你运行了什么、看到了什么。没跑过检查，不要说这一步成功了。

只问用户你自己查不到的事：

1. **这台机器的角色**：Hub、daemon，还是两者都是。一台机器可以两者都是。
2. **中转。** 用户已经有中转的话，问地址。没有的话，问用哪个域名（用户托管在 Cloudflare 上的域名），或者是否同意用 `workers.dev` 地址。
3. **令牌**：这台机器是 daemon，而 Hub 在别处时才需要。

规则：

- **令牌就是密码。** 不要把它写进单元文件、脚本、仓库、提交，也不要发给用户以外的任何人。Hub 和 daemon 自己会记住它。在 Hub 所在的机器上，用命令替换传给 daemon（`"$(weft-hub token)"`），不要打印出来。
- **配对码是有效十分钟的密码。** 只给用户本人看，并且等用户准备好配对时再生成。把 `Pairing code: …` 这一行原样交给用户，或者给它上面的二维码。
- **Cloudflare 是用户的。** 由用户登录：把 `npx wrangler login --device` 打印的地址交给用户。只用免费套餐：不升级套餐，不添加付款方式；命令要求其中任何一项时，停下来告诉用户。第 8 步的规则由用户自己添加：把表达式和步骤交给用户。
- **用 `sudo` 或改系统设置之前先问。** 这里的步骤都不需要。
- **重启之前先问。** 重启 daemon 会中断正在跑的那一轮。
- App 这部分是用户的事：安装、配对和第 7 步。没有 systemd 时，问用户想用什么方式让程序保持运行。
