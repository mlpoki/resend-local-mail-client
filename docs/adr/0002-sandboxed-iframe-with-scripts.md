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
