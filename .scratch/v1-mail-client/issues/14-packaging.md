# 14: 打包与安装包

**What to build:** 产出一个 Windows 安装包，在干净环境装完能启动、能配 Key、能列域名。

**Blocked by:** 13、09、10、05

**Status:** ready-for-agent

- [ ] `pnpm dist` 产出安装包，安装后从开始菜单可启动
- [ ] 全新用户配置下：启动 → 输 Key → 列出域名，全程无开发依赖
- [ ] 冷启动 < 3s（`Measure-Command` 记录）
- [ ] 卸载后 `userData` 保留，重装能读回原有数据

**Spec:** D-07
