# 安装 Weft

每台操作设备安装客户端，每台运行 Agent 的机器安装一个 daemon。只需一个个人 Cloudflare Hub。迁移过程中，请保留 Weft 以外的机器管理通道。

## 云端 Hub

准备与 [release](../../../../releases) 对应的源码、Node 24.22 或以上的 24.x 版本，以及启用了 Workers 和 Durable Objects 的 Cloudflare 账号。选择未占用的 Worker 名称和已激活区域中的独立子域名。若有多个账号，先设置 `CLOUDFLARE_ACCOUNT_ID`。`check` 只在本机构建，无需登录。

```sh
cd relay
npm ci
npm run hub -- check my-weft --domain relay.example.com
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write zone.read workers-routes.read workers-routes.write zone-waf.read zone-waf.write dns.read
npm run hub -- init my-weft --domain relay.example.com
```

部署工具使用单独的登录配置读取 DNS，管理 Worker、路由和区域防火墙。同一个 Worker 一次只运行一个部署任务，同时提供 Hub 和中转。部署工具检查域名归属，为该主机配置一条 WAF 拦截规则，关闭预览和 workers.dev 入口。只有带随机 128 位前缀的路径才能到达 Worker。请妥善保管路径码，更新时会沿用。没有自有域名时可省略 `--domain` 使用 workers.dev，此时只有 Worker 自身检查路径，没有区域 WAF。请勿在 WebSocket 前设置浏览器登录。

### 首台设备

1. 选择长期使用的设备，建议用常用手机。在 Weft 手动输入域名，扫描 `relay/.cloudflare/` 中的私密 SVG 二维码或粘贴配套的 `.invite` 文件内容。确认将这台设备设为唯一授权设备。
2. 保持应用打开直到连接成功。邀请十分钟内有效，仅可使用一次。断网后请在原设备上用同一个码重试。首次连接前安装中断或邀请过期，使用相同域名和过渡参数运行 `npm run hub -- invite my-weft`。该命令无法替换已登记的授权设备。命令会显示 UTC 过期时间，用完删除邀请文件和二维码。
3. 任意已配对客户端都可在「设置 → 连接与更新」邀请新客户端。在授权设备核对申请类型、设备和两端显示的六位数字，五分钟内确认。请拒绝非本人发起的申请。授权设备离线时，其他已配对设备仍可正常工作。
4. 卸载或换机前先配对新客户端，在原设备上点「转移授权」，五分钟内在新设备上接收。确认新设备显示「授权设备」后再移除旧设备。如果唯一授权私钥丢失，需要部署新 Hub 并从备份恢复。没有管理员恢复码。

临时部署机器用完后执行 `npx cf auth logout --profile weft`，再用 `npx cf auth delete weft` 删除该登录配置。

## 下载

在 [releases](../../../../releases) 里：

| 文件 | 内容 | 说明 |
| --- | --- | --- |
| `weft-server-…-x86_64-unknown-linux-gnu.tar.gz` | daemon，Linux x86_64 | 需要 glibc 2.35 或更新（Ubuntu 22.04） |
| `weft-server-…-aarch64-apple-darwin.tar.gz` | daemon，Apple Silicon 的 macOS | macOS 不让运行时，执行 `xattr -c weftd` |
| `weft-server-…-x86_64-pc-windows-msvc.zip` | daemon，Windows x86_64 | |
| `Weft_…-setup.exe` | App，Windows | 没有签名：SmartScreen 会拦一次，点「更多信息」→「仍要运行」 |
| `Weft_….dmg` | App，Apple Silicon 的 macOS | 没有公证：安装后执行一次 `xattr -cr /Applications/Weft.app` |
| `Weft-…-android-arm64.apk` | App，Android（arm64） | 系统询问时，允许浏览器或文件管理器安装应用 |
| `Weft-…-ios-arm64-unsigned.ipa` | App，iPhone 或 iPad（arm64） | 先用自己的 Apple 签名和描述文件签名再安装，不适用于模拟器 |
| `Weft_….app.tar.gz`、`latest.json` | 已安装的 App 自我更新时用的文件 | 不用手动下载 |

## 机器

1. 在机器安装至少一种支持的 CLI。确认运行 Weft 的系统账号可以使用 `codex`、`claude` 或 `agy`。
2. 在「设置 → 机器与 Agent → 添加机器」复制私密加入命令，到目标机器执行，在授权设备上核对终端显示的六位数字后批准。命令保存设备凭据后退出。
3. 在同一安装目录启动 `weftd`。默认数据目录为可执行文件旁的 `data/`。如使用其他目录，每次都传入相同的 `--data-dir` 绝对路径。请保护好这个目录。客户端应显示机器在线。daemon 主动向外连接，无需开放公网监听端口。
4. 配置用户服务时，使用与终端测试相同的程序、账号、主目录和 PATH。Linux 可设 `ExecStart=/opt/weft/weftd` 和 `Restart=on-failure`。不要在服务文件里写入邀请。daemon 可通过 `HTTPS_PROXY` 使用 HTTP 代理。客户端需要直连或系统级网络隧道。
5. 选中机器，登录 CLI 账号或添加模型供应方，再创建 Bot 和项目。分支留空直接使用项目目录。运行不受信任的代码前请先读[使用指南](guide.md)和[安全说明](security.md)。

## 备份与恢复空间

1. 更新所有 daemon 和客户端。暂停其他写入，等待会话结束和草稿同步，确认机器在线。在「设置 → 连接与更新」点击「加密备份」。保持应用打开，检查完成后的路径和跳过数量。重要文件请另留副本。
2. 当前设备保留最近五份完整备份，自动解密。重装或换设备前，在「恢复」选中备份，单独保存对应的恢复密钥。其他设备需要该密钥才能解密。如果原设备数据和密钥同时丢失，将无法恢复。旧口令备份无法导入。
3. 换 Cloudflare 账号时，部署新 Hub 并重新配对。恢复到新机器时使用空安装，选择尚不存在的目标目录，父目录必须存在。每次选择一台来源机器和一台目标机器。项目与工作树分别恢复到独立目录。请检查[文件排除规则](guide.md)。
4. 从 Linux Hub 迁移时，先导出再断开，保留 daemon 数据和旧 Hub 的回滚副本。用原 daemon 数据目录配对新 Worker，选择「仅恢复索引」，恢复路径留空。需要与备份匹配的本机记录。导出时原全局供应方和 Bot 环境变量会保存在各台 daemon 上。确认模型列表、转发和实际对话正常后再停旧服务。旧共享令牌不能用作设备凭据。
5. 完整恢复后如果只有登记失败，请填写刚才的恢复目录，选择「仅恢复索引」重试。确认会话、文件、CLI 登录、供应方和权限都正常后，再清理源数据。

## 更新

桌面端可在应用内更新，手机端用新版安装包覆盖安装。先结束运行中的任务和终端，再执行 `weftd update` 并重启服务。如果 0.1.7 的旧 Hub 和 daemon 在同一目录，旧更新器会尝试解压已移除的 Hub 文件。请手动从新版服务端压缩包中只替换 `weftd`，旧 Hub 继续运行至导出和验证完成。

Worker 使用与发布版本匹配的源码，在 `relay` 下执行 `npm ci`，按上文登录后运行 `npm run hub -- update my-weft`。保留原有 `HUB_KEY`。中转授权使用协议 7，客户端、daemon 和 Worker 需一起升级。只有从现有 Linux Hub 导出时才沿用协议 5 的控制连接。

从没有路径前缀的旧云端 Hub 升级时，首次使用 `invite` 代替 `update`，保留原域名、Worker、密钥和数据。先在一台新客户端领取授权。原客户端输入 `relay/.cloudflare/<id>/my-weft.path` 中的 32 位十六进制路径码。停止各台 daemon，指定原数据目录运行 `weftd --hub-path <prefix>`。两端均向原域名验证已有身份后才更新路径。验证完成后清理已停用的审批策略和密钥。

### 迁移期间共用域名

如果旧中转已绑定自有域名并且仅允许一个房间路径，在新 Hub 的部署命令后加上 `--domain relay.example.com --alongside old-relay`。过渡期每次运行都保留这两个参数。部署工具核实归属后在旧房间之外放行新路由。仅当原 workers.dev Hub 尚无设备且没有路径前缀时，才可用 `invite` 加一次 `--move-from-dev` 将其移到这个域名，原域名下的设备将断开。切换前验证备份、会话索引、双向通信和机器访问。把自定义域名移交新 Worker 后，把 `--alongside` 换为 `--finish`，保留 `--domain` 执行 `update`，移除临时路由并关闭旧路径。确认新连接可用后再删除旧服务和存储。

## 出问题时

| 现象 | 检查方法 |
| --- | --- |
| Worker 连不上或 WebSocket 返回 403 | 核对域名、路径、区域防火墙和代理。 |
| 收不到申请 | 打开授权设备上的 Weft，核对邀请和有效期。 |
| 配对后看不到机器 | 用同一数据目录再次启动 daemon，检查日志和服务 PATH。 |
| 自动记忆状态未确认 | 升级 daemon，检查 Bot 的 CLI 配置目录及项目覆盖项。 |
| 无法恢复 | 检查目标机器是否为空、父目录是否存在、备份和恢复密钥是否匹配。 |
