# Triage 标签

技能用五个规范角色描述 issue 状态。本文件把角色映射到本仓库实际使用的标记字符串。

| mattpocock/skills 中的标签 | 本仓库使用的标记 | 含义 |
| --- | --- | --- |
| `needs-triage` | `needs-triage` | 维护者需要评估 |
| `needs-info` | `needs-info` | 等待报告人补充信息 |
| `ready-for-agent` | `ready-for-agent` | 已完全写清，agent 可脱离人工开工 |
| `ready-for-human` | `ready-for-human` | 需要人来实现 |
| `wontfix` | `wontfix` | 不予处理 |
| （无对应角色） | `done` | 验收项全部满足，票面关闭 |

`done` 不在技能的五个规范角色里：triage 描述的是「这张票能不能开工、由谁做」，做完的票已经离开 triage。
本地追踪需要一个终态来区分「还在等人」和「已经关掉」，因此单独加这一行。

技能提到某个角色时（例如「apply the AFK-ready triage label」），使用上表右列对应的字符串。

本地 markdown 追踪方式下，标记记录为 issue 文件顶部的 `Status:` 行，而不是远程 label。
需要更换词汇时改右列即可。
