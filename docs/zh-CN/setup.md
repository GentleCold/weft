# 安装 Weft

每台操作设备安装客户端，每台运行 Agent 的机器安装一个 daemon。只需一个个人 Cloudflare Hub。迁移过程中，请保留 Weft 以外的机器管理通道。

## 云端 Hub

准备与 [release](../../../../releases) 对应的源码、Node 24.22 或以上的 24.x 版本，以及启用 Workers、Durable Objects 和 Zero Trust 的 Cloudflare 账号。在 Zero Trust 的登录方式中启用 One-time PIN。将下方的示例邮箱换成自己的完整邮箱，选择未被占用的 Worker 名称。`check` 只在本机构建，无需登录。

```sh
cd relay
npm ci
npm run hub -- check my-weft
npx cf auth create weft --device --scopes account:read user:read workers-scripts.read workers-scripts.write access-app.read access-app.write access-policy.read access-policy.write access-idp.read access-org.read
WEFT_APPROVER=owner@example.com npm run hub -- init my-weft
```

`cf` 使用名为 weft 的独立配置申请 Workers 和 Access 应用管理权限。如果有多个账号，请先设置 `CLOUDFLARE_ACCOUNT_ID`。部署命令会从账号中查询实际域名。一个 Worker 同时提供 Hub、中转和设备确认页。

部署命令在 Zero Trust → Access → Applications 创建[自托管应用](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/)，范围限定为该 Worker 域名下的 **/weft/approve**。选择 **Emails**，只允许指定的完整邮箱通过 One-time PIN 登录。**Email domain** 会允许整个邮箱域。Worker 面板的 Scope 指全站或预览的保护范围，**All traffic** 会拦截 WebSocket，**Previews only** 又保护不到正式确认页。保持这个开关关闭，避免其他策略覆盖整个域名。无痕访问 `/weft/approve` 应跳转登录，普通 HTTP 访问 `/weft/v1` 应返回 426。

如果创建 Worker 后安装中断，修复报错后用 `WEFT_APPROVER=owner@example.com npm run hub -- invite my-weft` 继续，保留原 Worker 和加密密钥。

在 Weft 手动输入主 Worker 域名，粘贴命令指出的私密文件 `relay/.cloudflare/*.invite` 里的首次邀请。十分钟后过期。如果首台客户端尚未加入就过期了，运行 `npm run hub -- invite my-weft`。用完删除该文件。之后在「设置 → 连接与更新」中邀请其他设备。

在浏览器打开确认页，用邮箱验证码登录，核对页面与 Weft 的请求编号，点击 **Approve device**。如果浏览器没带上请求编号，从 Weft 复制过去。五分钟内回到 Weft，发起请求的设备会自动接入。只确认自己发起的请求。临时部署机器用完后执行 `npx cf auth logout --profile weft`，再用 `npx cf auth delete weft` 删除该配置。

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
2. 在「设置 → 机器与 Agent → 添加机器」复制私密加入命令，到目标机器执行，按前面的步骤在浏览器里验证。命令保存设备凭据后退出。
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

Worker 使用与发布版本匹配的源码，在 `relay` 下执行 `npm ci`，按上文登录后运行 `npm run hub -- update my-weft`。保留原有 `HUB_KEY`。中转授权使用协议 6，客户端、daemon 和 Worker 需一起升级。只有从现有 Linux Hub 导出时才沿用协议 5 的控制连接。

从早期云端版本首次升级时设置 `WEFT_APPROVER`，保留每台设备的本地数据和 daemon 的 `identity.enc`。首次签名连接会验证原来的 X25519 私钥，机器编号和会话保持不变。请重新生成未使用的邀请。验证升级后删除 Worker 上遗留的 SMTP 密钥并撤销旧邮件密码。

## 出问题时

| 现象 | 检查方法 |
| --- | --- |
| Worker 连不上或 WebSocket 返回 403 | 核对主域名、代理和 Access 范围，只给 `/weft/approve` 开浏览器登录。 |
| 确认页无法登录 | 检查确认页路径、指定邮箱的策略和 One-time PIN 登录方式。 |
| 配对后看不到机器 | 用同一数据目录再次启动 daemon，检查日志和服务 PATH。 |
| 自动记忆状态未确认 | 升级 daemon，检查 Bot 的 CLI 配置目录及项目覆盖项。 |
| 无法恢复 | 检查目标机器是否为空、父目录是否存在、备份和恢复密钥是否匹配。 |
