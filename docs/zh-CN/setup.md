# 安装 Weft

一个人部署一个 Cloudflare Worker。每台操作设备安装客户端，每台运行 Agent 的机器安装 `weftd`。更新和恢复时请保留 Weft 以外的机器管理通道。

## 云端 Hub

准备与 [发行版](../../../../releases) 对应的源码、Node 24.22 或以上的 24.x 版本，以及已启用 Workers、Durable Objects 和 DNS 区域的 Cloudflare 账号。为 Weft 选择未占用的 Worker 名称和专用的空闲子域名。域名不带协议、端口和路径。管理多个账号时请先指定 `CLOUDFLARE_ACCOUNT_ID`。

```sh
cd relay
npm ci
npm run hub -- check my-weft --domain relay.example.com
export CLOUDFLARE_AUTH_USE_KEYRING=true
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write zone.read workers-routes.read workers-routes.write zone-waf.read zone-waf.write dns.read
npm run hub -- init my-weft --domain relay.example.com
```

`check` 只在本地构建，无需登录。命名 OAuth 配置允许安装程序读取 DNS、管理 Worker 和路由，并为专用域名设置 WAF 规则。请在没有其他 Cloudflare 凭据的终端执行。要改用其他配置名，请设置 `WEFT_CF_PROFILE`，并在`cf auth` 命令中用该名称。

同一时间只执行一次部署。安装程序检查域名归属，关闭 workers.dev 和预览地址，验证 WAF、Worker 绑定和实际的 Hub 身份挑战。WAF 仅放行带有 128 位随机前缀的路径。请保管好这个前缀，保持 WebSocket 可用。

### 第一台客户端

1. 在打算长期保留的设备上打开 Weft，手动输入 Worker 域名，然后扫描私有 SVG 二维码，或粘贴对应 `.invite` 文件中的配对码。安装程序会打印文件在 `relay/.cloudflare/` 下的位置及 UTC 过期时间。若使用足够宽且私密的终端，可以在 `init` 或 `invite` 后加 `--show-qr` 显示二维码。配对码不含域名。
2. 将这台客户端确认为唯一的授权设备，保持打开直到连上。邀请十分钟内有效，只能使用一次。网络中断后请先在同一台设备重试。如果首个邀请在登记前到期，运行 `npm run hub -- invite my-weft`。该命令无法替换已登记的授权设备。用完后删除邀请文件和二维码。
3. 在可信部署机器的系统钥匙串保留此配置。每次新开终端都设置 `CLOUDFLARE_AUTH_USE_KEYRING=true`，更新时复用登录。停用部署机器时运行 `npx cf auth delete weft` 并在 Cloudflare 撤销凭据。

`init`、`update` 和 `invite` 会在该账号临时预留一个 `weft-lock-…` 空名称，防止不同机器同时写入。它没有脚本、公网入口或存储。安装程序在核验完成或出错后释放本次预留。若进程被强制终止，请先确认没有部署任务在运行并核对当前 Worker，再仅移除对应的空锁。不要删除 Hub。

如果初始化停在名称预留阶段，请在原源码目录重试 `init`。若 Worker 已部署但尚未绑定域名，先运行 `npm run hub -- update my-weft` 完成绑定。域名可用后，`invite` 可以更新尚未使用的首个邀请，过程中不会上传本地代码，也不会覆盖正在进行的配对。不要为了重试而删除 Hub 密钥或存储。

### 添加设备

任意已配对的**客户端**都能发起邀请。打开「设置 → 设备网络 → 添加客户端」或「设置 → 机器 → 添加机器」。新客户端单独输入域名后扫码或粘贴配对码。可在复制命令前勾选隔离，审批时不能取消邀请中指定的隔离。更改后请重新复制，已生成的命令在过期前仍沿用原设置。添加机器请参阅[接入机器](#接入机器)。

在授权设备上核对请求类型、设备名和另一块屏幕上的六位数字，五分钟内确认。拒绝不认识的请求。授权设备离线时，已配对设备仍然可用。

更换授权设备前，先配对新客户端，在原设备上选「转移授权」，再于五分钟内在新设备接受。确认新设备已显示授权标记，再移除原设备。若丢失唯一的授权密钥，需新建 Hub 并[从备份恢复](#备份与恢复)。没有管理员绕过机制。

## 下载

从[发行页](../../../../releases)选择对应平台的文件。

| 文件 | 平台 | 安装方式 |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | Linux x86_64 | 解压 `weftd`，需要 glibc 2.35 或以上。 |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | Apple Silicon | 解压 `weftd`。 |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | Windows x64 | 解压 `weftd.exe`。 |
| `Weft_…-setup.exe` | Windows x64 | 运行安装程序。发布者未签名，SmartScreen 可能提示。 |
| `Weft_….dmg` | Apple Silicon | 拖入应用程序目录，应用尚未公证。 |
| `Weft-…-android-arm64.apk` | Android arm64 | 允许从文件管理器安装。 |
| `Weft-…-ios-arm64-unsigned.ipa` | iPhone 或 iPad arm64，iOS 16.4 及以上 | 需用自己的 Apple 身份和描述文件签名。 |
| `Weft_….app.tar.gz`、`latest.json` | 桌面更新器 | 供已安装的应用更新。 |

Windows 安装程序会通知资源管理器刷新 Weft 图标。如果任务栏仍显示旧图标，请从托盘完全退出 Weft，重新打开更新后的应用并核对版本。如果只有固定的快捷方式仍显示旧图标，取消固定后重新固定正在运行的 Weft。

macOS 更新后，WebKit 可能提示访问钥匙串中属于 Weft 的 WebCrypto 主密钥。Weft 需要设备密钥解锁本机配对资料和加密缓存。请核对应用和密钥名称后再允许访问，无需另行申请证书或加密账号。

安装前，把 `SHA256SUMS.txt`、`SHA256SUMS.txt.sig` 和下载的安装包放在同一目录。准备 Python 3.11 或以上版本和 `minisign`，在对应发行版的可信源码根目录执行以下命令。把示例改为实际文件名，可同时指定多个文件。

请检出发布页 **Build** 对应的提交。使用源码压缩包时，在命令中加入 `--manifest-sha256 DIGEST`，将 DIGEST 换为发布说明里的 **SHA256SUMS.txt** 摘要。

```sh
python3 .github/scripts/verify.py downloads/Weft_0.1.9_aarch64.dmg
```

命令会核验签名、签名中的版本和各文件的 SHA-256。只有当输出 **Verified Weft**，且版本和全部目标文件名都符合预期时才继续安装。iOS 请在自行签名前核对原始 IPA。安装后，可在配对页离线查看「开源许可」。配对后，从「设置 → 通用 → 版本与更新 → 开源许可」打开。

## 接入机器

1. 至少安装一种支持的 CLI。在将运行服务的系统账号下确认 `codex`、`claude` 或 `agy` 可以运行。
2. 从「添加机器」复制私有接入命令并在目标机器运行，核对终端和授权设备上显示的六位数字。审批后，命令保存设备凭据并退出。
3. 在同一安装目录再次启动 `weftd`。便携安装使用程序旁的 `data/`，共享 `bin/` 或只读安装使用系统用户数据目录下的 `weft/`。要明确选择配置目录，请每次都传同一个绝对路径 `--data-dir`。当两个目录都有设备身份时，必须明确指定。妥善保护该目录。
4. 确认机器在线。daemon 只监听回环地址，主动向外连接。设置用户服务时保持程序、配置目录、系统账号、主目录与 PATH 一致。Linux 可设 `ExecStart=/opt/weft/weftd` 和 `Restart=on-failure`。不要把邀请写进服务定义。daemon 支持 `HTTPS_PROXY`，客户端需要直连或系统级网络通道。
5. 在「设置 → 机器」选择机器，登录 CLI 账号或保存模型供应商。在通用目录或项目里打开话题，选择引擎、账号或供应商、模型及档位。需要独立 Git 工作树时再填写分支名。运行不受信任的项目之前，先阅读[使用指南](guide.md)和[安全说明](security.md)。

### 语言服务

没有语言服务也能使用查看器。要为可信工作树启用语义导航，请在运行 Agent 的机器上安装语言服务，在 `weftd` 服务环境中指定**可执行文件的绝对路径**。改完环境后重启 daemon。可执行文件和依赖请放在项目之外。

| 环境变量 | 服务示例 | Weft 自动添加的参数 |
| --- | --- | --- |
| `WEFT_LSP_RUST` | `rust-analyzer` | 无 |
| `WEFT_LSP_PYTHON` | `pyright-langserver` | `--stdio` |
| `WEFT_LSP_CPP` | `clangd` | 关闭配置、后台索引和 clang-tidy |
| `WEFT_LSP_SHELL` | `bash-language-server` | `start` |
| `WEFT_LSP_TYPESCRIPT` | `typescript-language-server` | `--stdio` |
| `WEFT_LSP_GO` | `gopls` | 无 |

语言服务用 daemon 的系统身份运行，也可能执行项目代码。服务按需启动，索引未就绪或工具链不全可能导致结果不完整。

## 备份与恢复

1. 结束运行中的任务，同步草稿，暂停其他写入，确保参与备份的机器在线。点击「设置 → 备份 → 新建备份」，保持客户端打开。检查保存位置、跳过的文件和缺少的原生会话数量。详见[备份内容](security.md#客户端备份)。
2. 客户端保留本机最新五份已完成的备份。更换设备或重装前，导出 `.weft` 文件，在「恢复」里选中对应副本并「查看恢复密钥」。文件和密钥分别保管。原设备本地密钥和恢复密钥都丢失后将无法解密。
3. 更换 Cloudflare 账号时，部署新 Hub 并重新配对。完整恢复需要刚配对的空机器。在备份里选择来源机器，指定父目录已存在、目标目录尚不存在的绝对路径。每个项目和工作树都会恢复到独立目录。逐台恢复。
4. 原机器要改配新 Hub 时，先停止 daemon 并妥善备份完整数据目录。给新 Hub 的「添加机器」命令追加 `--replace-pairing` 和 `--data-dir <原数据目录的绝对路径>`。核对六位数字并批准后，使用同一数据目录重启，选择「仅恢复索引」，恢复目录留空。常规更新保留原配对。若完整恢复后登记失败，则使用同一恢复路径重试「仅恢复索引」。保留原有数据，daemon 需要核实回执。
5. 检查项目、会话、附件、CLI 登录状态和供应方设置，再实际运行一轮，确认无误后再清理源数据。只想复制单个项目时，参阅[跨机器迁移项目](guide.md#跨机器迁移项目)。

## 更新

协议 11 将隔离设置绑定到邀请，每条跨机命令使用一张一次性票据。运行中的 Agent 可以直接使用其他普通机器上 daemon 的系统权限，客户端不再逐条询问。请在升级前隔离不参与的机器。Worker、daemon 和客户端需配套升级，协议不同的端会拒绝连接。保留 Hub 绑定、设备身份、配置、话题和第 3 版备份。供应商地址和密钥留在机器上。

如果目录中仍有持久命令授权、供应商 ID 仍保存在引擎配置中，或当前版本还不支持同步暂存，请先用 v0.1.17 完成升级，检查话题后重新备份。若第 3 版备份中的供应商设置仍在引擎配置上，请用 v0.1.17 恢复并重新导出。后续版本遇到这些旧格式会停止读取，保留原数据。

先结束运行中的任务、终端作业和待完成的项目传输。保留独立管理机器的通道，核对下载签名，备份数据目录、密钥、项目文件和 CLI 数据目录。复制数据库前先停止 daemon。核验更新前，保留原安装目录和已验证的 v3 备份。如果 Weft 拒绝打开存储，请保留原文件，在全新的配置目录中恢复数据。客户端不会导入本机保存的明文消息。

- 在对应源码的 `relay/` 下运行 `npm ci`，复用钥匙串中的配置，执行 `npm run hub -- update my-weft`。仅在凭据缺失或过期时重新登录。保留原 Worker、域名、路径、`HUB_KEY` 和 Durable Objects。
- 停服后手动替换为校验过的 daemon 二进制文件，再启动服务。保留原程序配置目录、系统用户和数据目录。
- 原地更新各客户端。确认授权标记、设备网络以及每台机器上的真实会话。正常更新保留配对。

换到其他账号的新 Hub 需要重新配对并[恢复数据](#备份与恢复)。

重新连接后检查通用目录、项目顺序、几条消息和文件，然后创建并核验一份新的 v3 备份。无法确定是否已送达的待发消息会保留，等你核对。

## 排查问题

| 现象 | 检查 |
| --- | --- |
| WebSocket 403 | 域名、私有路径、WAF 和网络代理。 |
| 没有审批请求 | 打开授权客户端，检查邀请是否过期。 |
| 配对后机器未上线 | 用原配置目录启动服务，检查 PATH。 |
| 记忆状态未知 | 检查CLI 目录和项目覆盖配置。 |
| 拒绝恢复 | 核对目标、父目录、备份文件及对应密钥。 |
