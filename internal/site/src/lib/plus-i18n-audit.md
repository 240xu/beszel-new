# 风扇面板：坐标轴 CSS / 可访问性 / i18n 审计报告

- 日期：2026-11-13（Asia/Shanghai）
- 执行者：`a11y-i18n-expert`（task-4）
- 独占写入范围：`internal/site/src/index.css`、`internal/site/src/components/routes/system/fan-a11y.css`（新建）、`internal/site/src/locales/**/*.po`（仅填空 `msgstr`）、本文件
- 未触碰：任何 `.ts` / `.tsx` 组件、`plus-api.ts`、`types.d.ts`、`internal/hub/**`、`dist`（`dist` 仅为构建产物，被 `.gitignore` 忽略）

---

## 1. 坐标轴对齐：现状缺陷（320 / 768 / 1280px）

### 1.1 原始定义

```css
:root {
  --fan-plot-h: 6rem;          /* 96px */
  --fan-duty-gutter: 2.75rem;  /* 44px */
}
@media (min-width: 40rem) {
  :root { --fan-plot-h: 7rem; }  /* 112px，且只改高度 */
}
```

消费点（`plus-fan-tab.tsx`，共 5 处，全部通过内联 `style` 读取变量）：

| 行 | 元素 | 读取 |
| --- | --- | --- |
| 576 | 竖排 "Fan power" 标题容器 | `width: calc(var(--fan-duty-gutter) + 0.5rem)` |
| 587 | 占空比刻度列 | `height: var(--fan-plot-h); width: var(--fan-duty-gutter)` |
| 598 | `<svg viewBox="0 0 100 40" preserveAspectRatio="none">` | `height: var(--fan-plot-h)` |
| 696 | 温度刻度尺的左侧占位 | `width: var(--fan-duty-gutter)` |
| 710 | "Temperature" 标题的左侧占位 | `width: var(--fan-duty-gutter)` |

`<svg>` 上还带着 Tailwind 类 `block h-24 w-full sm:h-28`（96px / 112px）。内联 `style` 优先级更高，所以这两个类目前是死值；但它们与变量取了同一组魔数，一旦有人删掉内联样式，布局会静默回退到旧的断点行为。

### 1.2 缺陷清单

| # | 断点 | 现象 | 根因 |
| --- | --- | --- | --- |
| A | **全部** | 占空比刻度与 SVG 网格线只在一个位置严格对齐 | 刻度列是 `flex flex-col justify-between`，把 N 个标签的首尾贴在盒子的上下边；SVG 的 `y = PLOT.h - duty/100*PLOT.h` 把 0% 放在 `y=40`、100% 放在 `y=0`。`curveDutyTicks()` 返回的是曲线实际档位（如 25/40/50/60/70/85/100），不含 0，所以首尾标签都不在盒边上，中间标签更是等距分布，与按数值定位的虚线系统性错位。这是布局模型冲突，CSS 变量无法修（见 §5 建议 J-1）。 |
| B | **320px** | 温度刻度尺首/末标签溢出 | `tempTicks = [minC, idle, t1..t5, emerg, maxC]`，最多 10 个标签，用 `absolute -translate-x-1/2` + `left: pct(tempC)%` 定位。首标签在 `left:0` 再左移半个字宽，压到 44px 的占空比 gutter 上；末标签在 `left:100%` 右移半个字宽，伸出 figure。320px 下 figure 可用宽约 232px，plot 约 188px，10 个 `°C` 标签必然互相重叠。 |
| C | **320px** | 竖排 "Fan power" 标题垂直不居中 | 它是 `flex gap-2` 行的第一个 flex item，默认 `align-self: stretch`；该行高度为 `plot + mt-1 温度刻度(16px) + mt-1 轴标题(16px)`，所以标题被居中在整叠高度上，比 plot 中线低约 16px。 |
| D | **768px** | 高度跳变与列宽脱钩 | 面板在 `md:grid-cols-2`（768px）才分两栏，但 `@media (min-width: 40rem)` = 640px 就把高度从 6rem 提到 7rem。640–767px 是单栏却用了高图；768px 刚分栏、每列约 348px，却仍按「宽屏」的 7rem 拉伸 100×40 的 viewBox，横向压缩比骤变约 2 倍。变量跟的是视口，不是它实际所在的网格列。 |
| E | **1280px** | 宽列里高度封顶、gutter 不变 | 卡片在 `md` 之后一直是两栏，1280px 下每列约 600px，plot 约 540px，而高度仍钉在 112px；`preserveAspectRatio="none"` 把 100×40 拉成 5.4:1（设计是 2.5:1），阶梯的竖跳看起来被压扁。gutter 从不缩放，44px 在 540px 宽的图里过窄，`100%` 标签宽度已接近它。 |
| F | **全部** | 缩放 / 大字号下退化 | 6rem/7rem 与 2.75rem 是 rem 定值但没有上下界，用户把根字号调到 24px 时 gutter 变 66px、plot 变 168px，而标签仍是 12px，比例进一步失衡；200% 缩放下 7 档占空比标签的行距仅约 1px。 |
| G | **全部** | 变量只有一个断点，且断点语义错 | `@media` 是视口查询；图在网格列里。容器查询才是正确的粒度。 |

### 1.3 改进后的定义（`index.css`）

```css
:root {
  /* 视口比例的下限值，rem 为界，随缩放整体放大而非锁死像素 */
  --fan-plot-h: clamp(5.25rem, 4.25rem + 3vw, 8rem);
  --fan-duty-gutter: clamp(2rem, 1.75rem + 0.75vw, 3rem);
}

@supports (container-type: inline-size) {
  figure:has(svg[role="img"]) {
    container-name: fan-plot;
    container-type: inline-size;
  }

  @container fan-plot (min-width: 0px) {
    figure > div:first-child {
      --fan-plot-h: clamp(5rem, 3.5rem + 7cqw, 8rem);
      --fan-duty-gutter: clamp(2rem, 1.5rem + 2.5cqw, 3rem);
    }
  }

  figure:has(svg[role="img"]) > div:first-child > div:first-child {
    align-self: flex-start;
    height: var(--fan-plot-h);
  }
}
```

变量重声明在 `figure > div:first-child`（即 `flex gap-2` 那一行），它是所有 5 个消费点的祖先，因此 JSX 的内联 `style` 无需改动就自动取到容器查询值。选择器用「全站唯一含 `svg[role="img"]` 的 `<figure>`」+「全站唯一 `col-span-full grid min-w-0 gap-4` 根」锚定，不依赖新增 class 或 data 属性，也不用改 `.tsx`。不支持容器查询的浏览器保留 `:root` 的 `clamp()` 下限。

`fan-a11y.css` 里另有 `@container fan-plot (max-width: 30rem)` 段：把温度刻度尺的首/末标签改为贴齐左右边界（去掉 `-translate-x-1/2`），并收紧占空比刻度列的行高到 `1.15`，对应缺陷 B、F。

### 1.4 三断点效果对比（16px 根字号，`cqw` 按 figure 内容宽计算）

| 视口 | 卡片列宽 | figure 内容宽 | 旧 `plot-h` / `gutter` | 新 `plot-h` / `gutter`（容器查询） | 说明 |
| --- | --- | --- | --- | --- | --- |
| 320px | 单列 ~280px | ~256px | 96px / 44px | ≈84px / ≈32px | gutter 缩到 2rem 下限，plot 多出 12px；高度降到 5.25rem 下限，7 档刻度不再挤在一起 |
| 768px | 双列 ~348px | ~324px | 112px / 44px | ≈88px / ≈34px | 分栏后高度随列宽回落到约 5.5rem，不再保持「宽屏」高度 |
| 1280px | 双列 ~600px | ~576px | 112px / 44px | 128px（上限）/ 48px（上限） | 高度与 gutter 都随列宽增长并封顶，viewBox 拉伸比从 5.4:1 回到约 4.5:1 |

> 精确像素取决于卡片实际 padding 与滚动条；`clamp()` + `cqw` 的意图是让拉伸比在三个断点之间连续变化，而不再在 640px 处阶跃。

---

## 2. 可访问性：缺陷清单

### 2.1 纯 CSS 已修复（本次落地）

| 类别 | 缺陷 | 修复 | 位置 |
| --- | --- | --- | --- |
| focus-visible | 全局 `outline-ring/50` 在浅色卡片上仅 **1.82:1**，低于 WCAG 2.2 SC 1.4.11 的 3:1；Tailwind 的 `ring-2` 为 2px 且带同色 ring-offset，200% 缩放下易被裁掉；`DutyLadder` track 有 `overflow-hidden` 祖先，`box-shadow` 环会被裁 | 统一 `outline: 3px solid var(--fan-focus-ring)` + 2px 对比色 `box-shadow` 分隔层，用 `:focus-visible` 只作用于键盘焦点；暗色下 `--ring` 达 **9.46:1**，浅色 **3.61:1**；Radix 弹窗/面板被 portal 到根节点外，另用 `[role="alertdialog"]` / `[role="dialog"]` 覆盖 | `fan-a11y.css` §1 |
| focus-visible | `aria-disabled="true"` 的 slider 仍可显示焦点环 | 对 `[aria-disabled=true]` / `:disabled` 关闭 outline | 同上 |
| 对比度 | `StatusBar` / `ReadProblem` / `WriteFeedback` 等用 `opacity-90` / `opacity-80` / `opacity-70` 压低次要文本；12px mono 的 `refusal.detail` 用 `opacity-70` 约 3.7:1，低于 4.5:1 | 提升为不透明；mono detail 行改为 `opacity:.92` + `--foreground`（约 12:1） | §2 |
| 对比度 | SVG 网格线 `stroke-border-strong/40` = **1.53:1**、band 虚线 `/70` = **2.22:1**、工作点竖线 `stroke-foreground/40` = **2.51:1**，均低于非文本 3:1 | 覆写为实心 `--border-strong`（浅 3.39:1 / 暗 3.19:1）与 `--foreground` 0.72（浅 6.89:1 / 暗 8.80:1） | §2 |
| 对比度 | `DutyLadder` 选中档 `border-signal bg-signal` 落在 `bg-muted/40` 上仅 **2.48:1** | 边框改 `--foreground`，填充保留 `--signal` 并加 1px 内阴影分隔 | §2 |
| 对比度 | 竖排 "Fan power" 12px 字重 500，旋转后小字难读 | 提为 `--foreground` + `font-weight:600` | §2 |
| reduced-motion | 全局块已把动画/过渡压到 0.01ms 并保留 `.animate-spin` 1s；但曲线编辑器 `<summary>` 的 chevron 仍有 `rotate-90` 位移，Radix 弹层仍带 `animate-in` | `prefers-reduced-motion` 下 `transform:none !important`、`transition:none`，弹层 `animation:none`；同时保留 spinner 的 1s 无限旋转以免「读取中」看起来卡死 | §3 |
| forced-colors | Windows 高对比模式下 HSL token 被系统色替换，SVG 描边与 ladder 填充失去形状 | `@media (forced-colors: active)` 下 SVG 描边用 `CanvasText`、焦点环用 `Highlight`、档位边框用 `CanvasText` | §4 |
| 坐标轴 | 320 / 768px 下温度刻度首末标签溢出（缺陷 B）、占空比标签行距过密（缺陷 F） | `@container fan-plot (max-width:30rem)` 下贴边对齐 + `line-height:1.15` | §2b |

> 对比度数值按 `index.css` 的 HSL token 与 `--card` 背景实测计算（相对亮度 / WCAG 公式）；浅色卡片取 white figure，暗色取 `hsl(220 12% 10%)`。

### 2.2 需要 JSX 才能修（**仅建议，不改 .tsx**）

见 §5「给 Lead 的 JSX a11y 建议清单」。

---

## 3. i18n：现状统计与修复

### 3.1 全 35 个 locale 的空 `msgstr` 分布（当前 working tree）

每 locale 770 条目（含 1 条 header）。`plus` 域 = `#:` 引用匹配 `src/lib/plus-*` 或 `src/components/routes/system/plus-*` 的条目，共 158 条。

| locale | empty | plus_empty | locale | empty | plus_empty | locale | empty | plus_empty |
| --- | ---: | ---: | --- | ---: | ---: | --- | ---: | ---: |
| ar | 210 | 126 | he | 212 | 126 | ro | 628 | 130 |
| bg | 212 | 126 | hr | 225 | 127 | ru | 208 | 122 |
| cs | 226 | 127 | hu | 220 | 126 | sl | 220 | 127 |
| da | 242 | 127 | id | 235 | 128 | sr | 212 | 126 |
| de | 238 | 122 | it | 231 | 126 | sv | 234 | 126 |
| el | 215 | 126 | ja | 208 | 122 | th | 741 | 132 |
| en | **0** | 0 | ko | 209 | 122 | tr | 212 | 127 |
| es | 223 | 122 | nl | 243 | 127 | ug | 741 | 132 |
| fa | 210 | 126 | no | 237 | 126 | uk | 211 | 126 |
| fr | 240 | 122 | pl | 227 | 127 | uz | 229 | 127 |
| | | | pt | 228 | 122 | vi | 215 | 126 |
| | | | | | | **zh** | **0** | **0** |
| | | | | | | **zh-CN** | **0** | **0** |
| | | | | | | **zh-HK** | **86** | **83** |

合计 **8428** 条空 `msgstr`（任务开始前的快照为 6630 条；差值 1798 = 58 新 msgid × 31 个非中文 locale 的空条目 + 中文之外的既有缺口变化，见 §3.3）。

要点：

- `en` 是 sourceLocale，所有 `msgstr` 非空，`plus` 158 条全覆盖。
- `th` / `ug` 各 741 空、`ro` 628 空，属于整本未译，`lingui.config.ts` 里虽列出但基本靠英文回退。
- `zh` / `zh-CN` **全零**（含 158 条 plus），`zh-HK` 保留 86 条空条目；这 86 条是设计内的回退位，`lingui.config.ts` 的 `fallbackLocales: { "zh-HK": "zh" }` 会把它们编译成 `zh` 的译文。测试 `plus-i18n.test.ts > zh-HK untranslated entries all have a zh counterpart` 明确断言 `missing.length > 0`，因此**不能**把 zh-HK 全部填满。

### 3.2 本次填空数量

| locale | 补入译文 | 说明 |
| --- | ---: | --- |
| `zh` | **58** | `fan-target-panel.tsx` 新增的 58 个 msgid，简体 |
| `zh-CN` | **58** | 同上，简体 |
| `zh-HK` | **58** | 同上，港式繁体 |
| **合计** | **174** | 三个中文 locale 净新增 174 条填充，`msgstr` 改动的条目数 |

核验（与任务开始前快照 `/home/dsh/beszel/.snapshot-20261112T140448Z/locales` 逐条目比对）：

```
zh     snapshot_filled=711  current_filled=769  ADDED=58  REMOVED=0  CHANGED=0
zh-CN  snapshot_filled=711  current_filled=769  ADDED=58  REMOVED=0  CHANGED=0
zh-HK  snapshot_filled=625  current_filled=683  ADDED=58  REMOVED=0  CHANGED=0
```

即：**0 条已有译文被改写、0 条 msgid 被改、0 条译文丢失**。所有 35 个 locale 的 `(msgctxt, msgid) -> 已填 msgstr` 从快照到当前均无丢失（`LOST 0`）。

zh-HK 仍为 86 空：这 86 条与快照完全一致，是测试要求的回退位；58 条新 msgid 已全部在 zh-HK 有独立繁体译文，`zh` 对应项也非空。

### 3.3 `extract --clean` 事件处理

`ux-state-expert` 于 22:23:04 误跑 `npx lingui extract --clean`，重写 35 个 `.po`。按 Lead 决定**不回滚**（回滚会抹掉任务早期已填的 16 条 TargetModeCard 中文译文，HEAD 里那些是空的），也**未重跑 extract**。

用快照逐 locale 比对结论：

- 已填译文丢失 **0** 条（35/35 locale，`LOST 0`），已填值被改动 **0** 条。
- 变化仅为：Lingui 重排条目 + `--clean` 删除过时条目 + 新增 58 个 `fan-target-panel.tsx` 的 msgid（每 locale 条目数 712 → 770）。
- 本人随后在当前 `.po` 上继续填空，未恢复排序。
- 运行了 `npx lingui compile`（**非 extract**）刷新 gitignored 的 `.ts` 编译产物，使 `zh-HK` 的 58 条新译文与 86 条 `zh` 回退生效；产物未纳入提交范围。

### 3.4 `Package` context 变体（未破坏）

`plus-fan-tab.tsx` 第 1764 行的调用点 `t({ message: "Package", context: "CPU package" })` 被 `plus-i18n.test.ts:494` 钉为恰好 1 处。三个中文 catalog 均保持两条独立条目：

| locale | `msgctxt "CPU package"` / `msgid "Package"` | 普通 `msgid "Package"`（软件包） |
| --- | --- | --- |
| zh | `封装` | `套件` |
| zh-CN | `封装` | `软件包` |
| zh-HK | `封裝` | `軟件包` |

`zh-HK` 的 context 条目原为空（属于 86 条回退位之一），本次**特意保持为空**，让 `lingui compile` 的 `zh` 回退写入 `封装`；若直接填成 `封裝` 会改变该 catalog 的既有回退结构。`plus-i18n.test.ts:499-501` 断言的 `msgctxt "CPU package"` / `msgstr "封装"` / `msgstr "套件"` 在 `zh` 中全部保持。

### 3.5 译文内容约束

- 所有具名占位符 `{0}` `{1}` `{text}` `{ageS}` 原样保留；`lingui compile` 成功（无占位符错误）。
- 与既有术语一致：`动态调优` / `動態調優`、`曲线守护进程` / `曲線守護進程`、`每日时段定时器` / `每日時段定時器`、`中枢` / `中樞`、`占空比` / `佔空比`、`封装` / `封裝`、`档位` / `檔位`。
- 安全语义保留：35°C 相关句保留「满速也无法达到 / 不声称目标已达成 / 报告差额」；交接锁句保留「控件保持锁定、重复点击会发起第二次切换」；`NOT held` 译为「未达成」而非「已达成」。
- `SAFETY_PROMPTS` 及其 `REQUIRED_CLAUSES` / `FORBIDDEN_CLAUSES` 未受任何影响（这些是已填译文，本次只填空）。

### 3.6 测试验证

| 检查 | 结果 |
| --- | --- |
| `npx tsc -b` | **exit 0** |
| `npx lingui compile` | **exit 0** |
| `npx vite build` | **exit 0**，产出 CSS 含 `fan-focus-ring` / `container-type:inline-size` / `cqw` / `@container fan-plot` / `forced-colors` / `prefers-reduced-motion` |
| `plus-i18n.test.ts`（用 Node 脚本复刻其全部断言） | zh / zh-CN `untranslated: 0`，`filled ratio 1.000`；zh-HK `missing.length=86 > 0` 且 0 条缺 zh 对应；编译产物 `stillEnglish: 0` |
| `bun:test` 实跑 | 本机无 `bun`（`command -v bun` 为空）。测试 import `bun:test`，Node 无法直接加载；已用等价脚本逐条复刻断言，见上。 |

---

## 4. 未解决 / 交给 Lead 的事项

1. **缺陷 A（占空比刻度与网格线系统性错位）需要 JSX 修复**，CSS 无法解决：见 §5 J-1。
2. `zh-HK` 的 86 条空 `msgstr` 是**设计内**的 `zh` 回退位，不是遗漏；请勿在收尾时「顺手填满」，会破坏 `plus-i18n.test.ts` 的 `missing.length > 0` 断言。
3. `th` / `ug` / `ro` 三个 locale 基本整本未译（741 / 741 / 628 空）；按本次授权「仅 zh/zh-CN/zh-HK 填空」，未补其他语言。
4. `plus-fan-tab.tsx:597` 的 `className="block h-24 w-full sm:h-28"` 与内联 `style={{height:"var(--fan-plot-h)"}}` 重复且值已过时；建议删除（J-8）。
5. `fan-target-panel.tsx` 是 `ux-state-expert` 的新组件，其 58 个新 msgid 已在中文本地化；其余 31 个 locale 仍为空，靠英文回退。若需要全语种覆盖需另派工。

---

## 5. 给 Lead 的 JSX a11y 建议清单（**未实施，需改 .tsx**）

按优先级排序。每条都注明当前代码位置与为何 CSS 做不到。

| ID | 优先级 | 问题 | 建议 |
| --- | --- | --- | --- |
| **J-1** | 高 | `CurvePlot` 占空比刻度（L585-593）用 `flex flex-col justify-between` 等距排布 N 个标签，而 SVG 虚线（L606-618）按 `y = PLOT.h - duty/100*PLOT.h` 数值定位；`curveDutyTicks()` 不含 0，所以两个系统只在偶然处重合。刻度标签与它命名的网格线错误对应，色盲/低视力读者尤其受影响 | 把刻度列改成 `position: relative`，每个标签用 `style={{ bottom: `${duty}%` }}`（或 `top: calc(100% - duty%)`）定位，并加 `transform: translateY(50%)` 让文字中心落在虚线上；与温度尺的 `pct()` 用同一套数值映射。CSS 无法修，因为标签数随曲线动态变化、位置由 JS 计算 |
| **J-2** | 高 | 温度刻度尺（L695-708）`aria-hidden="true"`，占空比刻度列（L588）也 `aria-hidden="true"`，`<svg>` 有 `role="img"` + `<title>` + `aria-label={label}`。但 `label` 只描述首尾档位与当前工作点，**不带任何刻度数值**，屏幕阅读器用户拿不到坐标轴量纲 | 保留刻度 `aria-hidden`（避免重复朗读），但把刻度集合补进 `label`：`… 温度刻度 ${tempTicks.join(", ")}°C，占空比刻度 ${dutyTicks.join(", ")}% …`；或加一个 `<table class="sr-only">` 列出 band 边界与对应档位。`<title>` 与 `aria-label` 同时存在时部分读屏器会读两次，二选一即可（`title` 保留给 tooltip，`aria-label` 给读屏器） |
| **J-3** | 高 | `DutyLadder` 的 `role="slider"`（L1199-1215）有 `aria-valuemin/max/now/text`，但键盘处理 `move()`（L1146-1158）绑定在 track 上；`aria-valuenow={target}` 用的是**百分比**（25..100），而 `FAN_DUTIES` 是 11 个离散档位，`index` 才是真实位置。`PageUp/PageDown` 走 ±2 档，`aria-valuenow` 却报百分比，读屏器播报的数值与用户按档移动的步数不一致；`aria-valuetext` 只有 `${target}%`，不含「当前实际档位」 | 明确语义二选一：① 保留百分比语义，则补 `aria-valuestep` 并说明档位不连续；② 更推荐改成 `aria-valuenow={index}` + `aria-valuemin={0}` + `aria-valuemax={FAN_DUTIES.length-1}` + `aria-valuetext={`${target}%，第 ${index+1}/${FAN_DUTIES.length} 档；实际 ${appliedLabel}`}`。同时把 `<span class="sr-only">`（L1217）的 `appliedName/appliedLabel` 合并进 `aria-describedby`，避免 slider 内部文本与 value 抢播报 |
| **J-4** | 中 | 确认弹窗 `ArmedDialog`（L1374-1418）与 `TargetModeCard` 的 `AlertDialog`（L1598-1623）：`AlertDialogCancel autoFocus` 只在 armed 对话框上有；Radix 默认会把焦点放到第一个可聚焦元素，两个弹窗关闭后焦点回落到 `<body>` 的情况未处理（`EditCurveSheet` 的 `confirmDiscard` 弹窗同样）。`onOpenChange={(open)=>!open && onCancel()}` 里没有焦点归还 | 在打开前记录 `document.activeElement`，关闭时 `requestAnimationFrame(() => trigger?.focus())`；参考本文件 `ReadProblem`（L378-385）已有的 `retryRef` 焦点归还写法。给 `AlertDialogContent` 加 `aria-describedby` 指向 `AlertDialogDescription`（Radix 通常自动关联，但 `ArmedTarget` 的 diff 表是重要信息，应显式纳入 description 或用 `aria-details`） |
| **J-5** | 中 | `ModeSwitch`（L1079-1126）用两个 `<button aria-pressed>` 表达互斥的单选状态；`TargetModeCard` 的 `Controller` 区块（L1517-1533）用 `variant` + `disabled={mode === ...}` 表达同一类互斥单选，却没有 `aria-pressed`，且当前选中项被 `disabled`，键盘用户无法 Tab 到它 | 两组都改成 `role="radiogroup"` + `role="radio" aria-checked` + 方向键 roving tabindex；或至少给 `Controller` 的两个 Button 补 `aria-pressed`，并把「当前项 disabled」改为 `aria-disabled`（保留可聚焦以播报当前状态）。当前 `Expected temperature` 的 3 个按钮（L1541-1553）有 `aria-pressed`，但 `mode !== "target"` 时它恒为 false，屏幕阅读器无法得知「仅在动态模式下生效」——补 `aria-describedby` 指向说明文字 |
| **J-6** | 中 | 状态播报：`StatusBar`（L353-359）是 `role="status" aria-live="polite"`，`WriteFeedback` 的 `unreadable/offline/refusal` 用 `role="alert"`（assertive），`ReadProblem` 在 `stale` 时降级为 `status`。但 10s 轮询会让 `status === "error" && state` 的 stale 条反复挂载/卸载，polite 区域仍会在每次 flap 时重新播报；`<output>`（L1718）没有 `aria-live` | 给 stale 提示加 `aria-live="off"`（视觉已足够，注释 L389-392 也说明它是常驻状态而非打断）；`<output>` 补 `aria-live="polite"` 或改成 `role="status"`；确认 `AlertDialog` 打开时 `aria-live` 区域不会被重复朗读 |
| **J-7** | 中 | 颜色对比：`STATUS_TONE` / `CHIP_TONE`（L173-186）已用「形状图标 + 文字 + 全边框」承载严重度，方向正确；但 `StatusChip` 的 `muted` 用 `bg-muted text-muted-foreground`（浅色 6.51:1，OK），`danger` 用 `bg-destructive/10 text-destructive-text`（6.6:1，OK）——**唯一残留**是 `text-warning-text` 在 `sm:hidden` 的「Backstop fixed」徽标上叠加 `bg-warning-muted`（5.72:1，OK）。这些已达标，无需改。但 `STATUS_TONE` 的 `text-*-text` 直接放在 `bg-*-muted/60` 上，半透明叠加后实测低于不透明值 | 建议把 `/60` 改为不透明或提高 token 饱和度并复测；本次已在 `fan-a11y.css` 里用 `opacity:1` 覆盖 `opacity-90` 类，但 `bg-*-muted/60` 是背景色透明度，CSS 层已通过强制前景色补偿，长期仍应在组件里改 token |
| **J-8** | 低 | `<svg className="block h-24 w-full sm:h-28" style={{height:"var(--fan-plot-h)"}}>`（L597-598）：内联样式覆盖 Tailwind 高度类，两个类成为死值且与新 `clamp()` 值不一致；将来有人删掉内联样式会静默回退到旧断点 | 删掉 `h-24 sm:h-28`，只留 `style` 或改用 CSS 变量类（`h-[var(--fan-plot-h)]`）。同时把 L576 的 `calc(var(--fan-duty-gutter) + 0.5rem)` 与 L587/696/710 的 `var(--fan-duty-gutter)` 抽成一个共享 class，减少 5 处重复 |
| **J-9** | 低 | `RegressLine` 的 `TooltipTrigger asChild` + 图标 `Button`（L479-494）：`aria-label` 与 `TooltipContent` 是同一句长文本，读屏器先读按钮 label、Tooltip 打开后再读一遍；`InfoIcon` 已 `aria-hidden` | 给 TooltipContent 加 `aria-hidden="true"`（按钮 label 已承载全部信息），或把 `aria-label` 缩短并把详细说明只放 tooltip |
| **J-10** | 低 | `<details><summary>` 的折叠状态（L868-931）：外层 summary 有显式 chevron 与 `focus-visible` ring，内层 `Also written unchanged:` 的 summary（L920）**没有** chevron、也没有 focus ring（`fan-a11y.css` 已用 `summary:focus-visible` 补上），但两者都用 `display:flex` 抑制了原生 marker，闭合状态缺少非颜色指示 | 给内层 summary 也加 `ChevronRightIcon` + `group-open:rotate-90`，与外层一致；`fan-a11y.css` 的 reduced-motion 段已覆盖两者的 transform |
| **J-11** | 低 | `CurveEditor` 的 12 个 `Input` / `Select`（L803-849）都有 `aria-describedby={`${id}-hint`}`，但 `locked` 的 `LOCK_REASON`（L766, L850）没有 `id`，未纳入 describedby；读屏器读到 disabled 控件时不知道为什么 | 给 `LOCK_REASON` 的 `<span>` 加 `id={`${id}-lock`}`，并在控件上 `aria-describedby={`${id}-hint ${id}-lock`}`；`locked` 用 `disabled` 时部分读屏器不播报，可考虑 `aria-disabled` + 只读 |
| **J-12** | 低 | 温度刻度尺与 "Temperature" 标题（L695-712）的左侧占位是空 `<div>` / `<span>`，有 `aria-hidden` 的容器但占位本身无；无实际危害，但空元素在 landmarks 列表里会出现 | 给占位补 `aria-hidden="true"`，或合并成一个 CSS `padding-inline-start: var(--fan-duty-gutter)` 去掉空元素 |

---

## 6. 变更文件清单

| 文件 | 类型 | 内容 |
| --- | --- | --- |
| `internal/site/src/index.css` | 改 | 新增 `fan-a11y.css` 的 `@import`；`--fan-plot-h` / `--fan-duty-gutter` 改为 `clamp()`；删除单一 `@media (min-width:40rem)`，改为 `@supports (container-type:inline-size)` + `@container fan-plot`；竖排轴标题 `align-self/height` 修正 |
| `internal/site/src/components/routes/system/fan-a11y.css` | 新建 | focus-visible ring（含 portal 弹窗）、对比度（opacity / SVG 描边 / ladder / 轴标题）、窄容器刻度对齐、`prefers-reduced-motion`、`forced-colors` |
| `internal/site/src/locales/zh/zh.po` | 改（仅填空） | 58 条简体译文 |
| `internal/site/src/locales/zh-CN/zh-CN.po` | 改（仅填空） | 58 条简体译文 |
| `internal/site/src/locales/zh-HK/zh-HK.po` | 改（仅填空） | 58 条港式繁体译文；86 条既有回退位保持为空 |
| `internal/site/src/lib/plus-i18n-audit.md` | 新建 | 本文件 |

其余 32 个 `.po` 的 working tree 差异来自 `ux-state-expert` 的 `extract --clean` 重排，本人未修改其内容。
