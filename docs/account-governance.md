# 账号养号、节奏控制与风控治理规范（Account Governance）

小红书社区审核与反作弊系统极度敏感：**单纯的浏览器自动化（能点发布按钮）远远不够**。高频脉冲发布、相似模板封面/开场帧、姊妹系列重影、批量改旧帖标题以及警告后盲目删帖或申诉，都会直接触发 `大量重复内容`、`不当医疗科普` 乃至永久警告/限流。

自 `rednote-steward` 引入一等核心模块 [src/lib/governance.mjs](../src/lib/governance.mjs) 起，**养号曲线、发帖节拍、编辑配额、跨系列多样性、流量骤降熔断与警告后联合冷静期**已内建为 CLI、MCP 与多账号守护进程的共用硬防线。

## 1. 四套内置治理预设（`xhs-ops governance presets`）

| 预设 ID | 适用阶段 | 默认核心约束 |
| --- | --- | --- |
| `new_account_warmup` | 新号起号 / 冷启动 | `D1–D7` 静默（`0 篇/日`）→ `D8–D14` `1 篇/日`（间隔 `>=8h`）→ `D15–D21` `2 篇/日`（`>=4h`）→ `D22+` `<=3 篇/日`；白天 `08:00–22:00 CST`；编辑上限 `2 条/日`、间隔 `>=1h` |
| `steady_healthy` | 成熟健康账号 | 每日 `<=3 篇`、白天 `08:00–22:00 CST`、发布间隔 `>=4h`；同系列单日 `<=1 篇`、跨系列间隔 `>=5`、姊妹系列 `30` 天冷静期；编辑上限 `5 条/日`、间隔 `>=30m` |
| `post_warning_cooldown` | 收到平台警告/限流/禁言 | 立即冻结 `publish_new`、`swap_copy`、`swap_cover`、`republish_deleted`、`swap_carousel`、`original_backfill`（默认 `7` 天，支持 `--allow-actions` 放行指定收口任务）；解冻后按 `1 → 2 → <=3 篇/日` 恢复 |
| `unrestricted` | 仅本地沙箱测试或显式豁免 | 关闭本地治理预检（仍受服务端/中枢策略约束） |

## 2. 六道强制防复发护栏

1. **发布节奏与静默窗（Warmup Ramp & Quiet Hours）**：严格避开零点脉冲连发，将发布约束在 `08:00–22:00 CST` 白天自然时段并强制最小间隔。
2. **编辑配额与间隔（Edit Quota & Interval）**：区分“新发”与“改旧帖”两条独立通道；严禁在短窗口内连续批量修改历史笔记标题/文案/封面（默认 `<=5 条/日`、间隔 `>=30m`，可设 `edit_quota_effective_after` 让既定视频替换收口不受阻断）。
3. **动作级冻结（Action Holds）**：在警告或评论禁言期精确锁定高敏写入类型（如冻结 `swap_copy`、`publish_new`、`original_backfill`），无需停机或卸载守护进程。
4. **跨系列与姊妹系列防重影（Series Diversity & Twin Cooldown）**：单日同系列 `<=1 篇`、相邻发布至少隔开 `5` 个不同系列，同基底姊妹系列（如 `*_paper_theatre` 与 `*_papercut_theatre`）默认冷却 `30` 天。
5. **流量骤降自动熔断（Traffic Auto-Freeze）**：检测到最近 24–72h 新发笔记中位观看 `<=20` 或周环比曝光跌超 `-35%` 时自动冻结 `publish_new`（指标缺失时 fail-open 不误伤）。
6. **警告后止损纪律**：绝不批量删帖、绝不高频刷申诉；先进入 `7` 天联合冷静期并排查视觉指纹（推荐 `v5` 多版式封面 `dHash >= 16/64` 且 `cos < 0.90`）与文案缺陷，待冷静期结束后以低频白日错峰恢复。

## 3. CLI 与 MCP 命令

```bash
# 查看内置预设
xhs-ops governance presets

# 查看某个账号当前生效策略（合并本地持久化与默认）
xhs-ops governance show --account ALIAS

# 套用预设（或通过 --file / --json 传入自定义策略）
xhs-ops governance set --account ALIAS --preset steady_healthy

# 一键启动警告后冷静期（可指定放行正在收口的动作）
xhs-ops governance cooldown --account ALIAS --days 7 --reason "post-warning cooldown" --allow-actions swap_video

# 执行零浏览器写入预检审计
xhs-ops governance audit --account ALIAS --action publish_new
```

对应 MCP 工具：`governance_presets`、`governance_status`、`governance_configure`、`governance_cooldown`、`governance_audit`。

## 4. 历史存量纯换文案处置经验（分级慢滴灌）

遇到因合规规则升级而积压的历史 `swap_copy`（仅改文案/标题不换视频）时：
1. **冷静期内零执行**：切忌紧接着平台“重复内容/仅替换标题”警告后扎堆刷旧帖；
2. **先洗净本地源稿**：在离线阶段修复 TTS 断词逗号、重复替换词与双免责声明；
3. **解冻后分级慢滴灌**：按 **P0（高危处方/拟医口吻）→ P1（绝对化/恐惧词）→ P2（预防性药名降噪）** 排序，以低频配额（如 `3 条/日`、间隔 `>=1h`、仅白天跨系列）温和消化。
