# 14: 托盘常驻、来信通知与开机自启

**What to build:** 关窗后应用留在托盘里继续收信；来信时弹 Windows 通知，点开跳到那封信；通知开关、免打扰（仅后台时弹）、音效（系统 / 自定义 / 关）都在设置里；开机自启可开关。这些全部走已有主进程能力，不引原生模块。

**Blocked by:** 13、06、05

**Status:** done

- [x] `closeToTray` 打开时关窗只是 `hide()`，进程与渲染进程存活，托盘图标可恢复窗口；关闭时关窗即退出
- [x] 托盘菜单含：显示窗口、立即同步、打开数据目录、退出
- [x] 一轮同步进来 3 封只弹 1 条汇总通知（合并为「3 封新邮件」），不是 3 条
- [x] 点击通知窗口打开并定位到收件箱；通知正文不出现邮件全文（只到发件人 + 主题）
- [x] `notifyOnNewMail=false` 不弹；`notifyOnlyWhenHidden=true` 时窗口在前台不弹
- [x] `notifySound=system` 用系统音；`custom` 时经 `settings.pickSound` 选文件（仅返回 `{ filename } | null`，绝不暴露绝对路径给渲染进程）、`settings.soundData` 播放；文件失效回落 `system` 并提示
- [x] 通知用 `silent: true`，声音由应用自己播，不依赖 toast XML
- [x] `pollBackgroundSeconds` 默认值由 `300` 调整为 `60`（同步更新 `src/shared/settings.ts` 及相关测试，仍支持 `0–1800` 自由配置）
- [x] `launchOnStartup` 写入/删除 `HKCU\...\Run` 项，值等于当前可执行文件路径；dev 下不启用
- [x] 打包后 `setAppUserModelId` 生效，通知显示应用名与图标而不是 "Electron"（主进程已在 `win32` 设置 `APP_USER_MODEL_ID`，打包真机验收归属 #15/#16）

**Spec:** D-05、新增 A-14 扩展字段、§9「后台驻留」

**UI 落点与边界约定（2026-12-01 策划拍板）：**

- 顶栏一级导航新增「设置」Tab（收纳轮询间隔、托盘行为、来信通知、音效、开机自启与凭据重置入口）。
- 本票前端只保功能、信息架构与 `data-testid` 可测性，**不做视觉精修**（统一留待本票完成后的 UI 重构专项 #14.5）。

**已知限制（写进设置页说明，不要隐瞒）：**

- 专注助手 / 勿扰模式会压掉 toast，应用无法绕过。
- 应用完全退出后不会通知；只有托盘常驻或开机自启时才收得到。
- dev 模式下 toast 可能显示为 "Electron"，以安装包验收为准。
