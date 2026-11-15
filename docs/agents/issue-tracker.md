# Issue tracker：本地 Markdown

本仓库的 issue 与 PRD 都以 markdown 文件形式存放在 `.scratch/`。

## 目录约定

- 一个 feature 一个目录：`.scratch/<feature-slug>/`
- PRD：`.scratch/<feature-slug>/PRD.md`
- 实施 issue：`.scratch/<feature-slug>/issues/<NN>-<slug>.md`，从 `01` 开始编号
- triage 状态写在每个 issue 文件靠近顶部的 `Status:` 行（角色字符串见 `triage-labels.md`）
- 评论与讨论追加到文件末尾的 `## Comments` 标题下

## 当技能说「publish to the issue tracker」

在 `.scratch/<feature-slug>/` 下新建文件（目录不存在则创建）。

## 当技能说「fetch the relevant ticket」

直接读取引用路径对应的文件。用户通常会直接给出路径或 issue 编号。

## 注意

本仓库已推送到 GitHub（`github.com/mlpoki/resend-local-mail-client`），但 issue 与 PRD 仍按上面的本地 markdown 约定管理，没有改用远程 issue。
若之后希望改用远程 issue，重新运行 `/setup-matt-pocock-skills` 切换即可。
