# 开发

怎么构建 Weft、代码放在哪里、界面是什么风格。设计遵循的规则、改动如何验证、版本和发布方式见 [AGENTS.md](../../AGENTS.md)（英文）。

## 从源码构建

需要稳定版 Rust 和 Node 22 或更新版本。

```
cargo build --release              # target/release 下的 weftd
cd app && npm ci
npm run dev                        # 在浏览器里跑客户端，仅用于开发
npx tauri build                    # 当前平台的桌面 App
cd ../relay && npm ci
npm run dev                   # 在本机跑中转，仅用于开发
```

Tauri 外壳需要平台的 WebView 库（[前置条件](https://tauri.app/start/prerequisites/)），仓库根目录的 `cargo build` 会跳过它。

## 目录

```
crates/proto     协议类型和常量，生成 app/src/proto
crates/common    daemon 基础设施：启动、经中转的隧道、隧道落到的本机监听、版本发布、数据库
crates/daemon    weftd：会话、存储、面向客户端的服务、工作区查询、终端、经由另一台机器的出口、CLI 适配器
app/src          SolidJS 客户端：lib（无状态）、state（各个 store）、views、styles（每屏一个文件）
app/src-tauri    Tauri 2 外壳
relay            云端 Hub、中转和可信设备审批
docs             使用指南、安装、网络与安全、限制和本页的英文版；docs/zh-CN 是中文版
docs/design      架构图及其源文件、logo
docs/screenshots README 用的截图
```

README 里的架构图由 `docs/design/architecture.html` 截图得到。

## 云端 Hub

`cf` 和 Cloudflare Vite 插件使用 `relay/cloudflare.config.ts` 构建一个 Worker。在 `relay` 里运行 `npm run hub -- check my-weft` 可在未登录时验证产物。云端 Worker 同时提供中转路径和 `/<prefix>/weft/v1` 的 TLS 控制连接。Hub 管理加密索引。设备授权以当前 Hub 连接为准，离线时仍可阅读缓存列表。私密配置见[安装说明](setup.md)。

## 界面风格

界面沿用知识库站点的主题：白底、近黑墨色文字、2 px 墨色描边、直角、OKLCH 粉彩色板、中文优先的无衬线字体。只有可以按下的东西带硬朗的偏移阴影，悬停时抬起、按下时下沉。系统开启 `prefers-reduced-motion` 时不播放动效。

代码、命令、路径、分支和模型 id 用 [JetBrains Mono](https://www.jetbrains.com/lp/mono/)（OFL-1.1）显示，字体随应用打包，所以在每台设备上都一样，不用连字。Bot 的头像是 16 个方块图案之一，颜色取自色板。图标是线条画，在任何尺寸下线宽一致，线端和转角都是方的。
