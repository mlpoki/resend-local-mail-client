# 0002 HTML 正文在允许脚本的沙箱 iframe 中渲染

状态：已采纳（V1）

邮件正文必须在与主界面隔离的环境中渲染。V1 的选择是：HTML 正文经 DOMPurify 净化后写入 `srcdoc`，iframe 使用 `sandbox="allow-scripts"`，**不加** `allow-same-origin`。

这个决定看起来与「邮件不得执行脚本」的立场相反：沙箱里允许脚本运行。理由是阅读窗格需要自适应高度，而高度只能由 iframe 内的脚本测量后 `postMessage` 回主界面。不透明源（无 `allow-same-origin`）保证了 iframe 内的脚本无法读写父页面、无法访问 cookie 与 localStorage，因此这是一个被限制到极小的执行面。

## Considered Options

- **禁脚本 + 固定高度**：安全边界更简单，但长邮件靠内部滚动，阅读体验明显更差。
- **`v-html` 直接插入 DOM**：DOMPurify 能删脚本，但邮件自带 `<style>` 会溢出到整个应用，可用 `position: fixed` 覆盖界面。不可接受。

## Consequences

- DOMPurify 净化是**前置必需**步骤，不是可选项；nonce 脚本是 iframe 内唯一允许运行的脚本。
- CSP 固定为 `default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-<随机>'`，远程引用一律不通。
- 高度消息必须校验 `event.source === iframe.contentWindow`；不透明源的 `origin` 恒为字符串 `"null"`，只验 origin 等于没验。
- **永不允许**同时出现 `allow-same-origin`。两者共存时沙箱等同于关闭，这是最容易在后续维护中被「顺手加上」的一项。
- 正文内链接点击在 iframe 内拦截，经主进程确认后用系统浏览器打开。

## 实测补充：`srcdoc` 会继承父文档的 CSP（2026-11-17）

框架 CSP 不是唯一生效的策略。**`srcdoc` iframe 会继承父文档的 CSP，两者取交集**，所以 bootstrap 脚本必须
被**两份**策略同时放行。

实测（真实应用壳，同一份 frame document）：

| 父文档 `script-src` | frame 内 nonce 脚本 |
| --- | --- |
| 无 CSP | 运行 |
| `'self'`（不含 nonce/hash） | **不运行** |
| `'self' 'sha256-<bootstrap>'` | 运行 |

后果：

- 父文档 `src/renderer/index.html` 的 `script-src` 必须额外放行 bootstrap 的 `sha256-`。它只授权那一段固定字节
  （bootstrap 不插值任何邮件内容，所以 hash 是常量），不放行任何主机或通配符，也不改变本节固定的框架 CSP。
- 这个 hash 一旦漂移是**静默失败**：邮件照常渲染，高度消息不再到达，阅读窗格塌成 0。因此
  `frame-document.test.ts` 既从源码重算 hash，又回去读 `index.html` 比对，两处锁住。
- 读高度必须延后一帧：在 `load` 里同步读 `documentElement.scrollHeight` 得到 **0**（实测：`load`、`load+100ms`
  都是 0，首个 `requestAnimationFrame` 才是 141/150）。所以首次上报由 `ResizeObserver` 触发，而不是同步读。
