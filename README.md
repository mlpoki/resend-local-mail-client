# Resend Local Mail

一个运行在 Windows 本地的 **Resend 邮件工作台**：将域名下 Catch-all 收到的来信汇聚到本地 SQLite 归档，提供快速全文检索、按收件地址管理、安全阅读、单封回复与后台托盘驻留。

> 本项目是单人自用的桌面邮件工作台，不是传统邮件服务器（不提供 IMAP / SMTP），不接入 Resend Inboxes，也不做批量群发。

## 界面预览

| 收件箱与侧栏导航 | 深色主题与自定义背景 |
| :---: | :---: |
| ![收件箱](docs/screenshots/inbox.png) | ![深色外观](docs/screenshots/dark-theme.png) |

| 邮件详情与安全阅读 | 写信与多身份回复 |
| :---: | :---: |
| ![邮件详情](docs/screenshots/detail.png) | ![写信回复](docs/screenshots/compose.png) |

## 核心特性

- **Catch-all 本地收件与全文检索**：增量水位同步 + 每日全量补偿，基于 SQLite WAL 与 FTS5（trigram）实现本地毫秒级搜索，支持收件箱 / 未读 / 星标 / 已归档 / 回收站分类与分页浏览。
- **收件地址管理**：侧栏自动归集 Catch-all 收件地址，支持搜索筛选、中央分页管理、地址置顶与隐藏。
- **安全阅读与附件管理**：HTML 正文经 DOMPurify 净化后在无 `allow-same-origin` 的沙箱 iframe 中渲染；正文外链需确认后交由系统浏览器打开；支持附件自动或按需下载到本地。
- **发件身份与易用的写信体验**：支持管理多个发件身份、草稿保存、回复时按三级策略自动匹配/回退 `From` 地址并给出清晰提示，提供基于 Tiptap 的所见即所得写信体验；发送超时记为 `unknown` 交由人工处置，杜绝静默重复发信。
- **回收站与彻底删除**：支持软删除、恢复、单封彻底删除与清空回收站（自动 `VACUUM` 回收空间），并通过本地墓碑记录确保已彻底删除的邮件不会在后续同步中重新出现。
- **Material Design 3 桌面体验**：可自由拖拽调宽/折叠的侧栏、明暗双主题与自定义背景毛玻璃通透度调节、右键上下文菜单、托盘常驻、来信汇总桌面通知（支持自定义提示音）与开机自启。
- **本地安全边界**：Resend API Key 仅由主进程经 Windows 系统密钥保护（`safeStorage`）加密保存，不入库、不写日志、不暴露给渲染进程。

## 下载与使用（Windows x64）

前往 [Releases](https://github.com/mlpoki/resend-local-mail-client/releases) 页面下载最新 `1.0.0` 版本：

- **`Resend-Local-Mail-1.0.0-x64-setup.exe`**：标准安装版（支持自选安装目录、开始菜单/桌面快捷方式，卸载保留本地数据）。
- **`Resend-Local-Mail-1.0.0-x64-portable.exe`**：绿色便携版（免安装单文件，可直接运行）。

首次启动按引导填入你的 Resend API Key（需具备域名与收发件权限），并在 Resend 控制台为域名开启 Receiving 与配置对应 MX 记录即可开始收信。

> 未签名提示：安装包目前未做商业代码签名，Windows SmartScreen 首次拦截时点击「更多信息 → 仍要运行」即可。

## 本地开发与构建

环境要求：Windows 10/11、Node.js `>= 22`、`pnpm`。

```bash
# 安装依赖
pnpm install

# 启动开发模式
pnpm dev

# 类型检查、单元测试与构建
pnpm typecheck
pnpm test
pnpm build

# 打包 Windows NSIS 安装包与便携版
pnpm dist
```

更多发版与打包细节见 [docs/release.md](docs/release.md)，核心架构决策见 [docs/adr/](docs/adr/)。

## License

[MIT](LICENSE)
