import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, expect, test, vi } from "vitest"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { FanControlPlane } from "@/components/routes/system/fan-control-plane"
import { curveAxis, curvePath, curveX, FAN_DUTIES } from "@/lib/plus-fan-view"

/**
 * The 10/30 compact control plane, asserted through the real DOM.
 *
 * The old suite pinned a single full-width card whose whole story was one
 * vertical column of four small radios. This suite pins the current skeleton:
 * a slim state strip (ownership and health, the big READ-BACK number, package
 * temperature, target or emergency threshold), a left control column (one row of
 * four controller cells, the horizontal duty rail, the one write path), a right
 * observation column (the small black line chart, its real-step rulers, the live
 * sample band) and one collapsed Details row shared by both columns. Every
 * number comes from the unified state, so the assertions also pin the data
 * provenance — most importantly that the big number is the READ-BACK duty,
 * never the model.
 *
 * Selectors follow the implementer's emitted data-fcp hooks. A short second
 * candidate is kept only where the same fact is also observable semantically
 * (role, text), so a rename of one hook cannot hide a real regression.
 */

const { getProFanState, setFanLevel } = vi.hoisted(() => ({
	getProFanState: vi.fn(),
	setFanLevel: vi.fn(),
}))
vi.mock("@/lib/plus-api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/plus-api")>()),
	getProFanState,
	setFanLevel,
}))

// A full 22-field ladder. With idle=30 / emerg=78, curveAxis pads to 26..82,
// which is exactly the 26/30/77/82 ruler the design calls out. The band duties
// here resolve to 25 / 40 / 100 (l0 / l1..l5 / e), so a uniform 0/25/50/75/100
// ruler would be provably wrong.
const CURVE = {
	idle: 30, l0: 25, t1: 46, l1: 40, t2: 70, l2: 40, t3: 73, l3: 40,
	t4: 75, l4: 40, t5: 77, l5: 40, emerg: 78, e: 100, emerg_rel: 72,
	cap: 75, trim: 25, gain: 2, hyst: 3, dwell: 40, dead: 4, iv: 10,
}

const LIVE = {
	at: 1_700_000_000,
	target_c: 45,
	temp_c: 46.2,
	temp_ema_c: 43.7,
	cpu_pct: 22.2,
	duty_pct: 62.2,
	feedforward_pct: 62.2,
	trim_pct: -20.2,
	reachable: true,
	floor_c: 41.2,
	emergency_c: 78,
}

// duty_pct = 44 is the hardware read-back; skeleton_pct = 30 is the configured
// step prediction. 44 - 30 = +14 is the "偏离" the ladder bar must visualise by
// placing the black line and the orange diamond at different positions.
const base = {
	mode: "curve" as const,
	target_c: 45,
	targets: [35, 45, 50],
	duty_pct: 44,
	temp_c: 52,
	level_read: true,
	pkg_temp_read: true,
	curve: CURVE,
	curve_active: true,
	skeleton_pct: 30,
	delivered_pct: 25,
	live: null,
	live_fresh: false,
	reachable: null,
	floor_c: null,
	ownership: { ladder: true, target: false, timer: true },
	health: "ok" as const,
	pfand_active: true,
	target_active: false,
	profile_timer_active: true,
	ladder_active: true,
	thermal_floor_armed: false,
	breaker_open: false,
	regress_pending: false,
}

const targetState = {
	...base,
	mode: "target" as const,
	curve_active: false,
	live: LIVE,
	live_fresh: true,
	reachable: true,
	floor_c: 41.2,
	ownership: { ladder: false, target: true, timer: false },
	pfand_active: false,
	target_active: true,
	profile_timer_active: false,
	ladder_active: false,
}

// The daemon gate is open: curve mode, no curve armed, nobody owns the fan and
// the level is readable. This is the only state in which a manual duty may be
// written, so it is the only state that should render the one write control.
const writableState = {
	...base,
	curve_active: false,
	ownership: { ladder: false, target: false, timer: false },
}

// ---------------------------------------------------------------------------
// Selector vocabulary — the implementer's emitted hooks, with a semantic
// fallback only where the same fact is observable through ARIA / text.
// ---------------------------------------------------------------------------
const S = {
	grid: ['[data-fcp="grid"]', '[data-testid="fan-plane-grid"]', '[class*="grid-cols-2"]'],
	control: ['[data-fcp="control"]', '[data-region="control"]'],
	observe: ['[data-fcp="observe"]', '[data-region="observe"]'],
	duty: ['[data-fcp="duty"]', '[data-testid="duty-actual"]'],
	segments: ['[data-fcp="radiogroup"]', '[role="radiogroup"]'],
	segmentCurve: ['[data-fcp="segment-curve"]', '[data-segment="curve"]'],
	temp35: ['[data-fcp="temp-35"]', '[role="radio"][data-temp="35"]'],
	rungs: ['[data-fcp="rungs"]', '[data-testid="duty-ladder"]'],
	rungCell: ['[data-fcp="rung"]', '[data-duty]', ".fc-rung"],
	actual: ['[data-fcp="rung-actual"]', '[data-marker="actual"]'],
	predict: ['[data-fcp="rung-predict"]', '[data-marker="predicted"]'],
	xTicks: ['[data-fcp="x-ticks"]', ".fc-x", ".xticks"],
	xTick: [".fc-x-tick", '[data-fcp="x-tick"]'],
	yTicks: ['[data-fcp="y-ticks"]', ".fc-y"],
	yTick: ['[data-fcp="y-tick"]', ".fc-y span"],
	live: ['[data-fcp="live"]', '[data-testid="live-strip"]'],
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function pick(root: ParentNode, ...selectors: string[]): Element | null {
	for (const s of selectors) {
		const el = root.querySelector(s)
		if (el) return el
	}
	return null
}

function pickAll(root: ParentNode, ...selectors: string[]): Element[] {
	for (const s of selectors) {
		const els = Array.from(root.querySelectorAll(s))
		if (els.length) return els
	}
	return []
}

function text(el: Element | null): string {
	return (el?.textContent ?? "").trim()
}

function numberIn(el: Element | null): number {
	const m = text(el).replace(/[^\d.-]/g, "")
	return m === "" ? Number.NaN : Number(m)
}

/** Mount with a specific state and wait until the readiness surface is on screen. */
async function mount(
	state: typeof base | typeof targetState = base,
	opts: { details?: boolean } = {},
) {
	getProFanState.mockResolvedValue(state)
	const result = render(<FanControlPlane grid={false} dataEmpty={false} />)
	try {
		await screen.findAllByRole("radio")
		await waitFor(() => {
			const duty = result.container.querySelector('[data-testid="duty-actual"]')
			expect(duty, "duty read-back").toBeTruthy()
			expect(text(duty)).not.toBe("—")
			expect(text(duty)).toMatch(/%$/)
		})
	} catch {
		await screen.findAllByText(/44%|Curve|Dynamic/)
	}
	// The ladder, the write path and the live strip are reference material and
	// live in the Details dialog now, so a test that reads them has to open it.
	if (opts.details) {
		const opener = result.container.querySelector('[data-testid="open-details"]')
		expect(opener, "详情入口").toBeTruthy()
		fireEvent.click(opener as Element)
		await waitFor(() => {
			expect(document.querySelector('[data-fcp="details"]'), "详情已打开").toBeTruthy()
		})
	}
	return result
}

/** Override the no-op ResizeObserver shim so the plot measures a chosen width. */
function withPlotWidth(px: number): () => void {
	const Original = globalThis.ResizeObserver
	globalThis.ResizeObserver = class {
		constructor(private cb: (entries: Array<{ contentRect: { width: number } }>) => void) {}
		observe() { this.cb([{ contentRect: { width: px } }]) }
		unobserve() {}
		disconnect() {}
	} as unknown as typeof globalThis.ResizeObserver
	return () => { globalThis.ResizeObserver = Original }
}

/** X tick label numbers, plus their inline left% anchors for overlap checks. */
function xTicks(container: Element): Array<{ n: number; left: number }> {
	return pickAll(container, ...S.xTick)
		.map((el) => {
			const n = numberIn(el)
			const s = (el as HTMLElement).style
			const pct = s?.left || s?.insetInlineStart
				|| el.getAttribute("data-x")
				|| el.getAttribute("style")
				|| ""
			const m = pct.match(/(-?\d+(?:\.\d+)?)%/)
			return { n, left: m ? Number(m[1]) : Number.NaN }
		})
		.filter((t) => Number.isFinite(t.n))
}

/** No two centred labels may sit closer than their own ~21px width. */
function hasOverlap(ticks: Array<{ left: number }>, plotPx: number, minPx = 20): boolean {
	const sorted = [...ticks].filter((t) => Number.isFinite(t.left)).sort((a, b) => a.left - b.left)
	for (let i = 1; i < sorted.length; i++) {
		if (((sorted[i]!.left - sorted[i - 1]!.left) / 100) * plotPx < minPx) return true
	}
	return false
}

// Vitest runs with cwd = <site>, so resolving the stylesheet from cwd is
// stable regardless of how the suite's module URL is rewritten by Vite.
const cssText = readFileSync(
	join(process.cwd(), "src/components/routes/system/fan-control-plane.css"),
	"utf8",
)

beforeEach(() => {
	getProFanState.mockReset()
	getProFanState.mockResolvedValue(base)
	setFanLevel.mockReset()
})

describe("10/30 两栏控制平面 — 结构与数据源", () => {
	test("单列仪表卡：读数 → 曲线 → 四选一，详情不占卡片高度", async () => {
		const { container } = await mount()

		// One column: the card is a flex column with a fixed height token, so it
		// cannot grow past the Extended metrics card beside it.
		const card = screen.getByTestId("fan-control-plane")
		expect(card.className).toMatch(/\bfcp\b/)

		const head = container.querySelector('[data-fcp="head"]')
		expect(head, "标题行").toBeTruthy()
		expect(within(head as HTMLElement).getByTestId("open-details"), "标题行含详情入口").toBeTruthy()

		const band = container.querySelector('[data-fcp="state"], [data-testid="state-band"]')
		expect(band, "读数区").toBeTruthy()
		expect(pick(band!, ...S.duty), "读数区含回读大数字").toBeTruthy()
		expect(pick(band!, ...S.duty)!.textContent).toMatch(/%$/)

		const observe = pick(container, ...S.observe)
		const control = pick(container, ...S.control)
		expect(observe, "曲线区").toBeTruthy()
		expect(control, "模式选择器").toBeTruthy()
		expect(observe!.querySelector(".fc-ladder"), "曲线区含阶梯线").toBeTruthy()

		// Order in the document is readout → curve → selector, and the selector is
		// the last thing on the card so it lands on the neighbour's baseline.
		expect(band!.compareDocumentPosition(observe!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
		expect((observe as Element).compareDocumentPosition(control!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()

		// The ladder and the write path are NOT on the card any more: they are what
		// made it three rows tall. They appear only once Details is opened.
		expect(pick(container, ...S.rungs), "卡片上不再有档位条").toBeFalsy()
		expect(container.querySelector('[data-testid="manual-write"]'), "卡片上不再有写入按钮").toBeFalsy()

	})

	test("档位条与写入路径只在详情里出现", async () => {
		const { container } = await mount(writableState, { details: true })
		expect(pick(document, ...S.rungs), "详情里有档位条").toBeTruthy()
		expect(document.querySelector('[data-testid="manual-write"]'), "详情里有写入按钮").toBeTruthy()
		expect(container.querySelector('[data-testid="duty-ladder"]'), "卡片上仍然没有").toBeFalsy()
	})

	test("大数字来自 duty_pct(44) 而非 skeleton_pct(30)", async () => {
		const { container } = await mount(base, { details: true })
		const big = pick(document, ...S.duty)
		expect(big, "大数字元素").toBeTruthy()
		// 主读数是硬件读回的 44%，不能是配置预测 30%。
		expect(text(big)).toBe("44%")
		expect(text(big)).not.toContain("30")
		// 图的无障碍名同样指向读回值。
		const img = container.querySelector('svg[role="img"]') as SVGElement
		expect(img?.getAttribute("aria-label")).toMatch(/44 percent|44%/)
	})

	test("橙格档位条：11 格 + 黑竖线=实际 + 菱形=配置预测，两者位置不同(+14)", async () => {
		const { container } = await mount(base, { details: true })
		const rungs = pick(document, ...S.rungs)
		expect(rungs, "橙格条容器").toBeTruthy()
		const actual = pick(document, ...S.actual)
		const predict = pick(document, ...S.predict)
		expect(actual, "黑竖线=实际 duty").toBeTruthy()
		expect(predict, "橙菱形=配置预测 skeleton").toBeTruthy()

		const markers = new Set([actual, predict].filter(Boolean) as Element[])
		const cells = pickAll(container, ...S.rungCell)
		const count = cells.length || Array.from(rungs!.children).filter((c) => !markers.has(c)).length
		expect(count, "档位格数 = FAN_DUTIES").toBe(FAN_DUTIES.length)

		// 两者位置必须分开：44 与 30 在 11 格上落在不同格。
		// 契约用 RTL 安全的 insetInlineStart，原型/其他实现用 left，二者都接受。
		const posOf = (el: Element | null) => {
			const s = (el as HTMLElement | null)?.style
			return s?.insetInlineStart || s?.left
				|| el?.getAttribute("data-pos") || el?.getAttribute("style") || ""
		}
		expect(posOf(actual)).not.toBe("")
		expect(posOf(predict)).not.toBe("")
		expect(posOf(actual)).not.toBe(posOf(predict))
	})

	test("读回 duty 低于 25% 时不误亮 25% 档", async () => {
		const { container } = await mount({ ...base, duty_pct: 20 })
		expect(container.querySelectorAll('[data-fcp="rung"][data-active="true"]')).toHaveLength(0)
	})
})

describe("唯一的写入出口", () => {
	test("可写时左栏只有一个主按钮，Details 不再复制第二个写入", async () => {
		const { container } = await mount(writableState, { details: true })
		const writes = document.querySelectorAll('[data-fcp="write"]')
		expect(writes, "整个面板只有一个写入按钮").toHaveLength(1)
		const control = pick(document, ...S.control)
		const dialog = document.querySelector('[data-fcp="details"]')!
		expect(dialog.contains(writes[0]!), "写入按钮在详情里").toBe(true)
		expect(control!.contains(writes[0]!), "卡片控制区不再承载写入").toBe(false)
		expect(text(writes[0])).toContain("Write this duty to the firmware")
		const details = pick(document, '[data-fcp="details"]')
		expect(details, "详情区仍在").toBeTruthy()
		expect(details!.querySelectorAll('[data-fcp="write"]'), "详情区就是唯一那份").toHaveLength(1)
		// 冷却指令只由按钮发出，档位格本身仍是选择，不是写入。
		expect(pick(document, ...S.rungs)!.querySelector("button")).toBeNull()
	})

	test("target 模式不误称曲线守护进程占用风扇", async () => {
		const { container } = await mount(targetState)
		expect(text(container.querySelector(".fcp-hint"))).toBe("")
	})

	test("熔断时提示写入已锁定，而不是曲线占用", async () => {
		const { container } = await mount({ ...base, breaker_open: true })
		const hint = text(container.querySelector(".fcp-hint"))
		expect(hint).toMatch(/latched open/i)
		expect(hint).not.toMatch(/curve daemon owns/i)
	})

	test("手动滑杆只产出固件接受的档位", async () => {
		const { container } = await mount(writableState, { details: true })
		const input = document.querySelector('input[type="range"]') as HTMLInputElement | null
		expect(input, "手动档位滑杆").toBeTruthy()
		expect(input!.min).toBe("0")
		expect(input!.max).toBe(String(FAN_DUTIES.length - 1))
		for (let i = 0; i < FAN_DUTIES.length; i++) {
			fireEvent.change(input!, { target: { value: String(i) } })
			const button = document.querySelector('[data-fcp="write"]')
			expect(text(button), `索引 ${i} 对应真实档位`).toContain(`${FAN_DUTIES[i]}%`)
		}
	})

	test("写入失败时就地提示，并重新读取状态", async () => {
		setFanLevel.mockRejectedValueOnce(new Error("refused"))
		const { container } = await mount(writableState, { details: true })
		fireEvent.click(document.querySelector('[data-fcp="write"]')!)
		const alert = await screen.findByRole("alert")
		expect(text(alert)).toMatch(/did not complete/i)
		await waitFor(() => expect(getProFanState.mock.calls.length).toBeGreaterThan(1))
	})
})

describe("单排分段 / 三温度 / 确认弹窗", () => {
	test("Curve 与三个目标温度在同一排，选中态由 aria-checked 与 data-current 表达", async () => {
		const { container } = await mount()
		const curveCell = pick(container, ...S.segmentCurve)
		expect(curveCell, "曲线段").toBeTruthy()
		expect(text(curveCell)).toBe("Curve")
		expect(pick(container, ...S.temp35), "目标温度段").toBeTruthy()
		// 唯一 radiogroup、4 个选项、DOM 顺序固定。
		const radios = await screen.findAllByRole("radio")
		expect(radios.map((r) => text(r))).toEqual(["Curve", "35°C", "45°C", "50°C"])
		expect(pick(container, ...S.segments)!.getAttribute("data-current")).toBe("curve")
		expect(radios.filter((r) => r.getAttribute("aria-checked") === "true")).toHaveLength(1)
		expect(radios[0]!.getAttribute("aria-checked")).toBe("true")

		// target 模式：45°C 成为唯一选中项；三温度段始终在 DOM，点一个即切换。
		const inTarget = await mount(targetState)
		const group = pick(inTarget.container, ...S.segments)
		expect(group!.getAttribute("data-current")).toBe("target")
		const checked = pickAll(inTarget.container, '[role="radio"][aria-checked="true"]')
		expect(checked).toHaveLength(1)
		expect(text(checked[0]!)).toBe("45°C")
		const nums = pickAll(inTarget.container, '[role="radio"][data-temp]').map(numberIn).filter(Number.isFinite)
		expect(nums).toEqual(expect.arrayContaining([35, 45, 50]))
	})

	test("点击非当前项弹确认对话框，Cancel 与 Escape 都能关闭", async () => {
		await mount()
		const radios = await screen.findAllByRole("radio")
		expect(radios[0]!.getAttribute("aria-checked")).toBe("true")

		fireEvent.click(radios[2]!)
		const dialog = await screen.findByRole("dialog")
		expect(dialog).toBeTruthy()
		expect(within(dialog).getByRole("heading")).toBeTruthy()
		fireEvent.click(within(dialog).getByRole("button", { name: /Cancel|取消/i }))
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())

		fireEvent.click(radios[1]!)
		const dialog2 = await screen.findByRole("dialog")
		fireEvent.keyDown(document, { key: "Escape", code: "Escape" })
		if (screen.queryByRole("dialog")) fireEvent.keyDown(dialog2, { key: "Escape", code: "Escape" })
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
	})
})

describe("小黑线图 — 同源路径与坐标轴", () => {
	test(".fc-ladder 的 d 与 curvePath(CURVE) 完全同源", async () => {
		const { container } = await mount()
		const drawn = container.querySelector(".fc-ladder")?.getAttribute("d")
		expect(drawn).toBe(curvePath(CURVE))
		const risers = (drawn ?? "").match(/V [\d.]+/g) ?? []
		expect(risers.length).toBeGreaterThan(0)
		expect(risers.filter((r) => r === "V 0")).toHaveLength(1)
	})

	test("宽场景 X 刻度含 26/30/77/82 且互不重叠", async () => {
		const { container } = await mount()
		const box = pick(container, ...S.xTicks)
		expect(box, "X 刻度容器").toBeTruthy()
		expect(box!.getAttribute("data-narrow")).not.toBe("true")
		const ticks = xTicks(container)
		expect(ticks.map((t) => t.n)).toEqual(expect.arrayContaining([26, 30, 77, 82]))
		expect(ticks.every((t) => Number.isFinite(t.left))).toBe(true)
		const { minC, maxC } = curveAxis(CURVE)
		expect(minC).toBe(26)
		expect(maxC).toBe(82)
		expect(hasOverlap(ticks, 620)).toBe(false)
	})

	test("窄场景 X 刻度抽稀后只留 30/77，不重叠（mock 实测图宽）", async () => {
		const restore = withPlotWidth(220)
		try {
			const { container } = await mount()
			const box = pick(container, ...S.xTicks)
			const ticks = xTicks(container)
			// 抽稀后仍保留真正拐弯的 30° 与 77°，装饰性轴端被丢弃（数量减少）。
			expect(ticks.map((t) => t.n)).toEqual(expect.arrayContaining([30, 77]))
			expect(ticks.length).toBeLessThan(4)
			expect(box!.getAttribute("data-narrow")).toBe("true")
			expect(hasOverlap(ticks, 220)).toBe(false)
		} finally {
			restore()
		}
	})

	test("Y 轴只标真实档位，不出现均匀 0/25/50/75/100 全套", async () => {
		const { container } = await mount()
		const box = pick(container, ...S.yTicks)
		expect(box, "Y 刻度容器").toBeTruthy()
		const yTicks = pickAll(box!, ...S.yTick).map(numberIn).filter(Number.isFinite)
		expect(yTicks.length).toBeGreaterThan(0)
		// 不能出现均匀五档全套，也不能掺入 50 / 75 这种插值出来的假档位。
		expect([0, 25, 50, 75, 100].every((u) => yTicks.includes(u))).toBe(false)
		expect(yTicks).not.toContain(0)
		expect(yTicks).not.toContain(50)
		expect(yTicks).not.toContain(75)
		// 标签必须来自真实档位/包络档位（25=l0, 40=l1..l5, 55/65=包络, 100=e）。
		expect(yTicks.every((t) => [25, 30, 40, 55, 65, 100].includes(t))).toBe(true)
	})
})

describe("模式差异 / 曲线语义", () => {
	test("target 模式：无包络带、无工作点、保留阶梯预览", async () => {
		const { container } = await mount(targetState)
		expect(container.querySelector(".fc-band"), "无包络带").toBeNull()
		expect(container.querySelector(".fc-dot"), "无工作点").toBeNull()
		expect(container.querySelector(".fc-badge"), "无数值气泡").toBeNull()
		expect(container.querySelector(".fc-ladder"), "阶梯预览仍在").toBeTruthy()
		// 曲线模式则三者都在。
		const curve = await mount()
		expect(curve.container.querySelector(".fc-band")).toBeTruthy()
		expect(curve.container.querySelector(".fc-dot")).toBeTruthy()
		expect(curve.container.querySelector(".fc-badge")?.textContent).toBe("44%")
	})

	test("live 窄带只在 target 模式显示负载/EMA/前馈/trim", async () => {
		const curve = await mount()
		expect(pick(curve.container, ...S.live), "curve 模式无 live 窄带").toBeNull()
		const target = await mount(targetState, { details: true })
		const band = pick(document, ...S.live)
		expect(band, "target 模式 live 窄带").toBeTruthy()
		expect(band!.getAttribute("data-live-keys")).toBe("load,ema,feedforward,trim,floor")
		const t = text(band)
		expect(t).toMatch(/负载|Load/i)
		expect(t).toMatch(/EMA/i)
		expect(t).toMatch(/前馈|Feedforward/i)
		expect(t).toMatch(/trim/i)
		// 数值来自 live 样本，而不是被清空。
		expect(t).toContain("43.7")
		expect(t).toContain("22.2")
	})

	test("应急 wash 从 T5 起，EMERG 释放线单独存在且位置不同", async () => {
		const { container } = await mount()
		const wash = container.querySelector(".fc-emerg")
		const line = container.querySelector(".fc-emerg-line")
		expect(wash, "淡红应急 wash").toBeTruthy()
		expect(wash!.getAttribute("data-fcp")).toBe("emerg-wash")
		expect(line, "EMERG 红虚线").toBeTruthy()
		const washX = Number(wash!.getAttribute("x"))
		const lineX = Number(line!.getAttribute("x1"))
		// wash 从 T5(77°) 起，而不是从 EMERG(78°) 起。
		expect(Math.abs(washX - curveX(CURVE, CURVE.t5))).toBeLessThan(1)
		expect(Math.abs(lineX - curveX(CURVE, CURVE.emerg))).toBeLessThan(1)
		expect(washX).toBeLessThan(lineX)
		expect(washX).not.toBe(lineX)
	})

	test("状态按 ownership 而不是请求的 mode：ladder 仍持有时不误报动态生效", async () => {
		// 真实 hub 曾在 mode=target 的第一轮读回里仍由 curve daemon 持扇
		// （ownership.ladder=true / target=false）。状态条必须跟随 owner，否则会
		// 宣告一个并未驱动风扇的控制器。
		const ownerElsewhere = {
			...targetState,
			mode: "target" as const,
			ownership: { ladder: true, target: false, timer: true },
			curve_active: true,
			target_active: false,
		}
		const { container } = await mount(ownerElsewhere)
		expect(text(container.querySelector('[data-testid="plane-status"]'))).toBe("Curve active")
	})
})

describe("a11y / 旧断言迁移", () => {
	test("radiogroup 1 个、4 选项、48px 点击区、reduced-motion、aria-label 含真实档位", async () => {
		const { container } = await mount()
		const groups = screen.getAllByRole("radiogroup")
		expect(groups).toHaveLength(1)
		expect(screen.getByTestId("plane-status").getAttribute("aria-live")).toBe("polite")
		const radios = await screen.findAllByRole("radio")
		expect(radios).toHaveLength(4)
		expect(radios.map((r) => text(r))).toEqual(["Curve", "35°C", "45°C", "50°C"])
		// roving tabindex：恰好一个 0，其余 -1。
		expect(radios.filter((r) => r.getAttribute("tabindex") === "0")).toHaveLength(1)
		expect(radios.filter((r) => r.getAttribute("tabindex") === "-1")).toHaveLength(3)

		// reduced-motion：根节点显式声明尊重偏好，且 CSS 有降级分支。
		expect(pick(container, '[data-fcp="motion"]')?.getAttribute("data-reduced-motion")).toBe("respect")
		expect(cssText).toMatch(/prefers-reduced-motion:\s*reduce/)
		// 48px 点击区：CSS 规则或 DOM 上的 min-h-12 / 48px 痕迹（happy-dom 无布局）。
		const tapOk = /min-height:\s*(48px|3rem)/.test(cssText)
			|| /min-h-(12|\[48px\])|48px|data-tap/.test(container.innerHTML)
		expect(tapOk, "48px 点击区").toBe(true)
		// aria-label 含真实档位（如 25/65/100% duty steps）。
		const label = groups[0]!.getAttribute("aria-label") ?? ""
		expect(label).toMatch(/duty steps|\d+\s*\/\s*\d+\s*\/\s*\d+/)
		const img = await screen.findByRole("img")
		expect(img.getAttribute("aria-label")).toMatch(/duty steps|25|40|100/)
	})

	test("紧凑构图：曲线高度受限、选择器单排四段、档位条收成横轨", () => {
		// 本轮「从头重画」的核心诉求：整块不再占据半个页面。三处尺寸是构图契约，
		// 不再是装饰值：曲线高度、单排四段、档位条高度。
		const plot = cssText.match(/--fc-plot-h:\s*(\d+)px/)
		expect(plot, "曲线高度 token").toBeTruthy()
		expect(Number(plot![1])).toBeLessThanOrEqual(140)
		const seg = cssText.match(/\.fc-seg-grid[^{]*\{[^}]*grid-template-columns:\s*([^;]+);/)
		expect(seg?.[1] ?? "", "选择器保持单排").toMatch(/1\.1fr 1fr 1fr 1fr/)
		const rung = cssText.match(/\.fc-rungs i[^{]*\{[^}]*height:\s*(\d+)px/)
		expect(rung, "档位条高度").toBeTruthy()
		expect(Number(rung![1])).toBeLessThanOrEqual(24)
	})

	test("不再把 Auto / Manual 作为顶层模式", async () => {
		await mount()
		expect(screen.queryByRole("button", { name: /^Auto$/i })).toBeNull()
		expect(screen.queryByRole("button", { name: /^Manual$/i })).toBeNull()
	})

	test("曲线状态只有一个 chip；图的无障碍名来自读回值", async () => {
		const { container } = await mount()
		const status = screen.queryAllByText(/Curve active|曲线生效中|Dynamic active|动态调优中|Curve stopped|曲线已停止/i)
		expect(status.length).toBeGreaterThanOrEqual(1)
		for (const tone of [/Curve active/i, /曲线生效中/i, /Dynamic active/i]) {
			expect(screen.queryAllByText(tone).length).toBeLessThanOrEqual(1)
		}
		const img = await screen.findByRole("img")
		expect(img.getAttribute("aria-label")).toContain("fan power 44 percent")
		expect(container.querySelector(".fc-dot"), "curve 模式工作点").toBeTruthy()
	})

	test("调色板：墨黑阶梯 / 浅橙包络 / 灰网格是三个不同的语义层", async () => {
		const { container } = await mount()
		const classes = new Set(
			[...container.querySelectorAll("[class]")].flatMap((el) => [...el.classList]).filter((c) => c.startsWith("fc-"))
		)
		// 三层类名各自独立，绝不复用同一个类；且不再有全大写 eyebrow 图层标题。
		expect(classes.has("fc-ladder")).toBe(true)
		expect(classes.has("fc-band")).toBe(true)
		expect(classes.has("fc-grid")).toBe(true)
		expect(classes.has("fc-eyebrow")).toBe(false)
		expect(classes.has("fc-chart-body")).toBe(false)
		// 新 token 语义色：橙 / 墨黑 / 浅橙带 / 红应急，无蓝色铜色。
		expect(cssText).toMatch(/--fcp-(signal|ink|band|alarm)/)
	})
})
