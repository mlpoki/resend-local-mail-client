# 15: 打包与安装包

**What to build:** 将版本号升至 `1.0.0`，产出 **Windows NSIS 标准安装包** 与 **Windows 便携版（portable）**，统一嵌入项目高清 `.ico` Logo 图标；在干净环境装完能启动、能配 Key、能列域名；托盘、通知、开机自启在安装包上真的能用。

**Blocked by:** 14.8、14.7、14.6、14.5、14、13、09、10、05

**Status:** ready-for-agent

## 前置检查（打包前必过）

在制作安装包前，先确认最近几轮（地址管理、回收站、彻底删除、UI 重构）之后全量回归全部绿灯：

- [ ] `pnpm typecheck`、`pnpm test`、`pnpm build` 全绿
- [ ] 全量 11 套真实 Electron E2E 全绿：`e2e:credentials`、`e2e:credentials:edge`、`e2e:domains`、`e2e:sync`、`e2e:mail-list`、`e2e:attachments`、`e2e:mail-detail`、`e2e:identities`、`e2e:outbound`、`e2e:compose`、`e2e:tray`

## 打包与验收要求

- [ ] `package.json` 版本号更新为 `1.0.0`
- [ ] 从现有蓝底信封项目 Logo 生成规范多分辨率 Windows `.ico` 图标，统一用于主程序 `.exe`、NSIS 安装向导、开始菜单/桌面快捷方式、任务栏进程图标与 Toast 通知
- [ ] 配置 `electron-builder`（及 `pnpm dist` 脚本），一次构建产出：
  - **Windows NSIS 安装包**（支持自定义安装目录、创建桌面与开始菜单快捷方式、卸载保留 `userData`）
  - **Windows 便携版（`portable`）**（免安装单文件或免安装绿色包，可直接运行）
- [ ] 全新用户配置下：安装后从开始菜单可启动 → 输 Key → 列出域名，全程无开发依赖；便携版同样可正常启动运行
- [ ] 冷启动 < 3s（`Measure-Command` 记录）
- [ ] 卸载后 `userData` 保留，重装能读回原有数据
- [ ] 安装后 toast 显示应用名与图标（不是 "Electron"）；开机自启项指向安装目录的可执行文件

**Spec:** D-07
