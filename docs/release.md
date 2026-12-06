# Windows 打包与安装验收

在 Windows x64 的项目根目录运行。前置回归全部通过后执行打包命令。

```powershell
pnpm install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw '依赖安装失败' }
foreach ($check in 'typecheck','test','build') {
  pnpm $check
  if ($LASTEXITCODE -ne 0) { throw "pnpm $check 失败" }
}
$suites = 'credentials','credentials:edge','domains','sync','mail-list','attachments','mail-detail','identities','outbound','compose','tray'
foreach ($suite in $suites) {
  pnpm "e2e:$suite"
  if ($LASTEXITCODE -ne 0) { throw "e2e:$suite 失败" }
}
pnpm dist
```

`pnpm dist` 会重新构建应用，用现有蓝底信封 Logo 生成 `build/icon.ico`，并在 `%LOCALAPPDATA%\ResendLocalMail\dist` 生成以下两个分发文件。NSIS 会在输出目录执行临时程序来生成卸载器。本机从项目目录运行该程序会报临时文件错误，使用用户本地目录可正常生成。两种版本均包含 Electron 与 SQLite 运行时。

- `Resend-Local-Mail-1.0.0-x64-setup.exe` 是带向导的 NSIS 安装包。可更改安装目录，向导会创建桌面及开始菜单快捷方式。
- `Resend-Local-Mail-1.0.0-x64-portable.exe` 是免安装单文件。每次运行会解包到独立临时目录，应用数据使用 Windows 当前用户的 `%APPDATA%\Resend Local Mail`。开机自启由安装版注册。

## 成品验收

1. 在全新 Windows 用户或没有应用资料的用户配置上，选择自定义目录安装。从开始菜单快捷方式启动，使用 `Measure-Command` 计量从启动到主窗口出现的时间，要求小于 3 秒。
2. 在首次启动页输入测试 Key。打开域名页，确认列出账户域名。另用干净配置直接启动便携版，确认首启和域名页可用。
3. 开启关闭到托盘，关闭窗口后用托盘图标恢复窗口。同步一封测试邮件，确认 Windows Toast 显示 `Resend Local Mail` 和蓝底信封图标。
4. 在设置中开启开机自启。用 `Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'` 确认注册项指向所选安装目录中的 `Resend Local Mail.exe`。关闭自启并确认注册项移除。
5. 卸载安装版，确认 `%APPDATA%\Resend Local Mail` 中的数据库和加密凭据仍在。重新安装并从开始菜单启动，确认应用能读取原有数据和域名，无需重新输入 Key。
