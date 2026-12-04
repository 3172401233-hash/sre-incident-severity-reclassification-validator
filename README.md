# sre-incident-severity-reclassification-validator

事故分级变更离线验证器：用 Node.js 24.16.0 重放事故事件与影响范围，重建每个阶段的正确等级、通知对象和错误预算影响，并审计旧通知/预算系统因等级粘滞导致的**错误等级、漏通知、错位发送**与**恢复顺序**。

本仓库不依赖任何第三方包，只使用 Node.js 内置模块（`node:test`、`node:fs`、`node:child_process` 等）。已在 `Node.js v24.16.0`（`node --version`）下验证。

## 背景场景

示例输入 `examples/incident-input.json` 复现了题目中的事故：

- 01:00 `checkout-web` 局部错误率升高，开单为 **SEV-3**，旧系统只路由到结账值班与 `#incidents`。
- 01:26 共享支付核心 `payment-core`（tier0）与结账链路同时受损，影响 82 万用户、跨两个区域，范围策略判定升级为 **SEV-1**；升级事件被两个集成通道重复投递（相同 `changeId`）。
- 02:12 支付回滚后降级 **SEV-2**；02:47 结账修复后降级 **SEV-3**；03:06 范围清空进入 **SEV-4**，03:20 关单。
- 一条携带旧标签 `SEV-1` 的状态回写在 03:25 才到达（事件时间 02:20），属于晚到/乱序回写。
- 旧通知系统与错误预算始终按开单等级 **SEV-3** 和初始 SLO（`slo-checkout-availability`）计算：SEV-1 阶段的支付值班、平台 SRE、事故指挥官、高管待命组、SEV-1 战情频道全部漏通知；`payment-core` SLO 在 SEV-1 阶段烧掉 1636.8 误差秒，旧预算完全未归因。

## 快速开始

```bash
node --version          # 期望 v24.16.0
node --test             # 运行全部测试（node:test 内置测试运行器）

# 运行示例验证并生成报告（不发送任何通知）
node src/cli.js examples/incident-input.json --out examples/incident-report.json

# 或使用 npm 脚本
npm test
npm run validate
```

CLI 也支持 `node src/cli.js`（默认读取 `examples/incident-input.json`，报告输出到 stdout）、`--summary`（只打印中文摘要）和 `-`（从 stdin 读取 JSON）。

## 通知安全声明

**本工具是纯离线验证/演练工具，不会发送任何通知。** 代码中没有任何 PagerDuty、Slack、邮件、短信或 Webhook 客户端调用；`notifications` 段落只生成 `deliveryMode: "dry-run"` 的通知计划与幂等投递记录（状态为 `planned` / `dry-run-dispatched` / `duplicate-suppressed`）。`README`、CLI 摘要和报告的 `notifications.doesNotSendRealNotifications` 均显式声明这一点。

## 输入格式

输入为单个 JSON 对象，六个核心输入与题目一一对应：

| 字段 | 对应输入 | 说明 |
| --- | --- | --- |
| `incidentEvents` | 事故事件 | 生命周期事件流：`incident_opened`、`scope_update`、`severity_change`、`status_writeback`、`incident_closed`；支持 `changeId`（重复升级分组）、`at`（事件时间）、`receivedAt`（到达时间）、`severity`（事件声称等级） |
| `impactScopes` | 影响范围 | 按时间排列的范围快照：`at`、`affectedUsers`、`regions[]`、`services[]{id,criticality,errorRate}`、可选 `sourceEventId` |
| `sloDefinitions` | SLO | 每个 SLO 的 `serviceId`、`availabilityTarget`、`windowSeconds`、`trafficRps`；也可直接给 `budgetSeconds` |
| `notificationRouting` | 通知路由 | 等级 → 接收对象数组（`recipientId/type/name/channel/endpoint`），如 `SEV-1`、`SEV-2`、`SEV-3`、`SEV-4` |
| `errorBudget` | 预算 | `windowSeconds` 与 `balances.<sloId>.consumedSecondsBeforeIncident`（事故前已消耗） |
| `recoveryEvents` | 恢复事件 | `at`、`type`（`rollback_completed`/`config_fix_applied`/`health_check_passed` 等）、`phase`/`phaseTitle`、`targets[]` |

可选字段：

- `severityPolicy`：数据驱动的分级规则（有序、首条命中），默认使用 `src/policy.js` 中的 SEV-1→SEV-4 策略；规则支持 `all/any` 嵌套与 `affectedUsers`、`regionCount`、`maxErrorRate`、`topTierRank`、`affectedServiceCount` 指标及 `gte/gt/lte/lt/eq/neq/in/notIn` 操作符，末尾需有 `always: true` 兜底规则。
- `processing.lateThresholdSeconds`：晚到判定阈值（默认 300 秒）。
- `legacySystem`：被审计的旧系统配置与实际发送记录，包括 `lockedSeverity`（粘滞等级）、`budgetScopeSloIds`（旧预算统计的 SLO）和 `sentNotifications[]`（旧系统实际发送日志，用于漏通知/错位发送比对）。

## 计算与输出

`node src/cli.js ... --out report.json` 生成的报告包含：

- `summary`：阶段数、等级路径、最高等级、通知/漏通知/错误等级/晚到/恢复计数、预算汇总。
- `stages[]`：每个范围阶段的 `startAt/endAt`、`durationSeconds`、策略判定等级与命中规则、范围快照、进入原因（开单/扩大升级/降级/同等级刷新）、挂接的等级变更与回写事件。
- `severityAudit`：
  - `wrongLevels`：`legacy-sticky-severity`（旧系统全程按初始等级）与 `event-asserted-mismatch`（事件/晚到回写携带等级与范围判定冲突）两类错误等级；
  - `duplicateGroups`：相同 `changeId` 的重复升级分组与主事件/重复事件。
- `notifications` / `notificationAudit`：dry-run 通知计划、幂等投递记录、被抑制的重复投递、`missed[]`（按阶段窗口 + 接收对象匹配旧发送日志）、`staleLegacySends[]`（旧系统按错误等级发出的错位通知）、分阶段覆盖率。
- `budget` / `budgetAudit`：每个阶段 × 每个 SLO 的误差秒 `duration × errorRate`、失败请求数、预算消耗比例、按正确等级的燃烧桶；与旧预算（仅初始 SLO、全部重标为粘滞等级）对比，输出少计秒数和等级错标明细。
- `recovery`：按**事件时间**排序的 `order[]`（序号、时间、类型、目标、当时等级）、按 `phase` 聚合的 `phases[]`、按服务的 `serviceSequences`，以及恢复动作与后续范围快照的交叉验证 `scopeChecks[]`（`improved/recovered/regressed`）。
- `lateWritebacks[]`：晚到/乱序事件的滞后秒数、到达时事件时间水位、归位阶段与处置说明。
- `findings[]`：带稳定 `code` 的中文审计结论（`WRONG_LEVEL_*`、`MISSED_NOTIFICATION`、`DUPLICATE_UPGRADE_COLLAPSED`、`DUPLICATE_NOTIFICATION_SUPPRESSED`、`LATE_WRITEBACK_REORDERED`、`BUDGET_UNDERREPORTED`、`RECOVERY_ORDER`、`DRY_RUN_ONLY` 等）。

## 关键边界处理

- **重复升级**：相同 `changeId` 的事件分组，最早事件为主事件，其余记为重复；阶段由范围快照重建，每个“阶段 × 接收对象”只有一个幂等键 `incidentId::stageId::recipientId`；重复事件重放的投递意图被 `DryRunDispatcher` 抑制并计数。
- **降级**：相邻阶段等级变低即生成 `downgraded` 转换并解析新等级路由；等级路径完整保留 SEV-1→SEV-2→SEV-3→SEV-4。
- **状态回写晚到**：权威时间线一律按事件时间 `at` 排序归位；同时按 `receivedAt` 回放到达顺序，用事件时间水位识别乱序（`outOfOrder`）与滞后（`arrivalLagSeconds` 超阈值）；晚到回写携带的旧等级会被策略判定驳回并计入错误等级。

## 项目结构

```
package.json              # 脚本：npm test / npm run validate（零依赖）
src/
  policy.js               # 数据驱动分级策略与指标求值
  time.js                 # 时间解析与格式化
  input.js                # 输入校验
  timeline.js             # 事件排序、阶段重建、重复分组、晚到检测
  notifications.js        # 转换、通知计划、dry-run 幂等投递、漏通知审计
  budget.js               # SLO 误差预算归因与旧预算对比
  recovery.js             # 恢复顺序、分阶段聚合、范围交叉验证
  validator.js             # runValidation 总装与 findings
  cli.js                  # 命令行入口
examples/
  incident-input.json     # 题目场景的完整输入
  incident-report.json     # 由 npm run validate 生成的示例报告
test/
  policy.test.js
  timeline.test.js        # 范围扩大、重复升级、降级、晚到回写
  notifications.test.js   # 重复通知幂等、漏通知/错位发送
  budget.test.js
  recovery.test.js        # 乱序恢复、分阶段恢复、反弹检测
  validator.e2e.test.js   # 示例场景端到端断言
  cli.readme.test.js       # CLI 冒烟与 README 声明守护
```

## 测试覆盖

执行 `node --test`（或 `npm test`）运行全部 7 个测试文件、44 个用例，重点覆盖题目要求：

- **范围扩大**：SEV-3 中间态 → tier0/82 万用户/双区域 → SEV-1；部分恢复 → SEV-2；继续恢复 → SEV-3；清空 → SEV-4。
- **重复通知**：相同 `changeId` 的重复升级合并；`DryRunDispatcher` 幂等抑制重复投递；端到端断言 SEV-1 六个接收对象各恰好一条、重复事件触发的 6 次重放全部被抑制。
- **分阶段恢复**：乱序恢复事件按事件时间排序为 rec-1→rec-4，聚合为止血/恢复/验证三个阶段，并与范围错误率交叉验证（含恢复后反弹的负向用例）。

测试还断言了漏通知精确集合（SEV-1 阶段 5 个未覆盖对象、SEV-2 阶段 2 个）、旧预算少计 `1636.8` 误差秒、晚到回写归位 `stage-4` 等场景结论。
