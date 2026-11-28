# Beszel Pro 代码质量审计

日期：2026-11-14
范围：风扇控制平面（ours-only 扩展层）与共享基线上的改动
定位：基于 henrygd/beszel 上游（只读监控）的 **Pro 扩展控制平面**。
上游 telemetry、guard、drift 测试不 fork、不替换；Pro 只在其上增加统一状态、
连续控制律可视化、双守护互斥与三档目标调优。

## 1. 统一命名表（本轮收敛）

| 概念 | 规范名 | 旧/别名 | 语义 |
|---|---|---|---|
| 真实读回档位 | `duty_pct` | `FanState.level` / `level_label` / `appliedLevel` / `live.duty_pct` / `appliedPct` | 从设备 `GetLevel()` 读回，**唯一真值** |
| 静态阶梯预测 | `skeleton_pct` | `WantFor` / `skeletonPct` / `band.dutyPct` | 配置曲线的 WantFor，**不是**运行档位 |
| 连续律预测 | `delivered_pct` | `trimDuty` / `deliveredPct` | `base + clamp((T-centre)*GAIN,±TRIM)`，**不是**运行档位 |
| 幽灵名 | — | `applied_duty_pct` | 全仓不存在，**禁用** |
| 写入请求值 | `FanWrite.level` | `levelWrite` | 操作员想写的档位，不是读回值 |
| CPU 温度 | `temp_c` | `pkg_temp_c` / `live.temp_c` | Pro 统一为 `temp_c` |
| 控制器选择 | `FanTargetMode("curve"\|"target")` | — | 选哪个守护 |
| 写动词 | `FanMode("auto"\|"manual"\|"restart")` | — | 阶梯守护的写操作，**与上者不同词汇** |
| 守护归属 | `ownership.{ladder,target,timer}` | `pfand_active` / `ladder_active` / `target_active` / `profile_timer_active` | 权威在 `ownership`，扁平字段仅作旧端点镜像 |
| 目标模式采样 | `live` + `live_fresh` | `FanTargetState.live` | `null` 表示无采样；`live_fresh` 恒存在 |
| 执行闸门 | `curve_active` | — | `mode=curve && ladder active`；target 模式恒 false |

**关键约定**：`skeleton_pct` / `delivered_pct` 永远不得当作 `duty_pct` 显示。
UI 的 caption 显式给出 `配置阶梯 30% → 41% (+11)` 的偏离，而不是让阶梯冒充运行点。

## 2. 消除的重复/悬空状态

- 旧：`FanState`（/state）+ `FanTargetState`（/target）+ 两个 poller，采样时刻不同可互相矛盾。
  现：`ProFanState`（/pro/state）+ **一个** `useProFanState()` 轮询、一个 1s 时钟、一个写路径。
- `FanTargetPanel` 从「自带 poller + 自己写」改为**受控组件**；`toFanState()` / `toFanTargetState()`
  是纯投影，不是第二份真值。
- `target.state` 残留：`pfan-mode curve` 与 `POST /pro/mode` 双重清理；
  `readLive()` 再加 mode/守护/双向新鲜度/live.mode 四重门禁。
- `wantFor` 由 Go 端第二份端口改为**委托 `plus.WantFor`**（消除 T5..Emerg 区间漂移，
  该漂移曾让 `delivered_pct` 与前端模型差 30 点）。
- 已知仍存在（有意为之，非缺陷）：`reported()` 在 `fan-target-view.ts`（私有）与
  `pro-fan-state.ts`（导出）各一份；`targetChoices` 与 `proTargetChoices` 同义。
  两者都只做空值兜底，不承载状态，合并收益低于改动风险。

## 3. 扩展边界（Pro vs 上游）

- **上游共享基线（不 fork）**：全部 telemetry、`plus-fan-view.ts` 的曲线数学、
  `plus-api.ts` 的请求封装、`plus-metrics` / `plus-refusals`、`types.d.ts` 基础类型、
  guard 与 drift 测试、`monitor-compare` 等。
- **共享基线上扩展（modified-tracked）**：`plus-fan-tab.tsx`（统一面板）、
  `plus-api.ts`（新增 pro 端点，旧 API 全保留）、`types.d.ts`（新增 Pro* 类型）、
  `internal/hub/api_plus.go`（注册 pro 路由）、`index.css` / 35 个 .po、`utils.ts`（上游修复）。
- **ours-only（上游不存在）**：`api_plus_pro.go` / `api_plus_target.go`、
  `pro-fan-state.ts` / `fan-target-panel.tsx` / `fan-target-view.ts` /
  `fan-curve-envelope.ts` / `fan-a11y.css`、现场 `pfand-target.py` / `pfan-mode` /
  `pfan-schedule` 与时段定时器。
- 原则：alg 层纯函数零 React / 零 lingui / 零 fetch，上游 drift 测试继续有效；
  Pro 状态层不写上游表结构，只读守护发布的文件 + 设备读回。

## 4. 质量约束（本轮以测试钉死）

| 约束 | 钉子 |
|---|---|
| 单一轮询 | `plus-fan-tab.guard.test.ts`：`= useProFanState()` 恰好 1 次、旧 hook 0 次 |
| 一条曲线骨架路径 | guard：`curvePath(curve)` / `role="img"` / `<title>{label}</title>` 存在 |
| ARIA slider 契约 | DOM：`aria-valuenow` = 百分比、`aria-valuetext` = `"60%"`（19 处断言） |
| 操作安全文案 | `plus-i18n.test.ts` 13 条 SAFETY_PROMPTS 必须有 zh / zh-CN 译文 |
| `live` 契约 | Go `TestReadLiveGating` 8 子用例 + `TestLiveAnyEncodesNilAsNull` |
| 应急直写 E | Go `TestDeliveredForEmergencyBypassesCap` |
| 控制律端口一致 | Go `TestWantForMatchesPlusCurve` 逐温度对比 `plus.WantFor` |
| 包络算法 | `plus-fan-view.test.ts` 119/119 |
| 全套 | lib 315/315 + DOM 19/19 + `tsc -b` 0 + `go test -tags=testing` PASS |

## 5. 本轮审阅发现并修复的真实缺陷

来自 pro-backend / pro-quality 只读审阅（详见交付报告）：
1. `omitempty` 让 `number|null` 契约变成字段消失（json/v2 把 nil map 编成 `{}`）
2. 新鲜度单向判断，未来时间戳可绕过；`live.mode` 缺失时跳过校验
3. 应急档 `deliveredFor` 钳到 CAP，与 pfand `setL E` 及前端 `trimDuty` 差 30 点
4. `regress_at` 缺失会让回归倒计时变 NaN
5. `proMode` 把 systemctl 输出回传客户端（违反仓库既有原则）
6. 新端点零 Go 单测（`go test -tags=testing` 实测可编译，豁免不成立）

## 6. 遗留 / 后续

- 旧 `/state` 的 `pfand_active` 来自 `/proc` 扫描，Pro 用 systemd 查询，切换瞬间
  两者可能不同；前端已统一走 Pro，仅外部旧脚本可能观察到。
- `PRO-QUALITY-AUDIT.md` 之外的 `pro-fan-model.ts` 未单独产出：其职责
  （`curveForMode` / `displayDuty` / `modeConsistent`）已由
  `pro-fan-state.ts` 的 `proCurve` / `toFanState` / `proOperatingPoint` +
  后端 `ownership` / `live_fresh` 覆盖，避免再造一层悬空抽象。
- 12 条 JSX a11y 建议（见 `plus-i18n-audit.md`）中 J-4..J-12 仍未实施；
  J-3 完整 index 语义被 DOM 测试 19 处断言钉死，需先改测试。
- 公网主 JS 455KB 明文经隧道偶发截断（见 `PANEL-READ-DIAGNOSIS.md`），
  根治需静态压缩 / `manualChunks`，属独立一轮。
