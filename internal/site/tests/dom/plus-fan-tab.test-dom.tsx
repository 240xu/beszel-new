import { beforeEach, describe, expect, test, vi } from "vitest"
import { fireEvent, screen, within } from "@testing-library/react"
import { renderWithI18n } from "./render"
import { PlusFanTab } from "@/components/routes/system/plus-fan-tab"
import { FAN_DUTIES } from "@/lib/plus-fan-view"
import type { FanState } from "@/types"

/**
 * The fan panel, rendered.
 *
 * Everything here used to be unprovable: `src/lib/plus-fan-tab.guard.test.ts` reads the
 * *source text* of `plus-fan-tab.tsx` and asserts that a string is present in the file.
 * That proves the file contains a sentence, never that the sentence reaches an operator.
 * These tests drive the real component through the real macro transform, so a claim
 * about what the panel says has to survive the DOM.
 *
 * The panel is reached through `PlusFanTab` rather than through an exported
 * `DutyLadder`, on purpose: the ladder is only reachable through the mode switch and
 * the read state, so the test also proves the panel *wires* the ladder, which is what
 * the source-grep suite could not do.
 */

const { getFanState, setFanLevel, getProFanState } = vi.hoisted(() => ({
	getFanState: vi.fn(),
	setFanLevel: vi.fn(),
	getProFanState: vi.fn(),
}))

vi.mock("@/lib/plus-api", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/plus-api")>()),
	getFanState,
	setFanLevel,
	getProFanState,
}))

/** A full 22-field ladder. Present in the target fixture on purpose: the merged
 *  card still draws the configured curve as a reference while it is not
 *  executing, so a "no curve on record" fallback must not be what hides the
 *  legacy write controls. */
const CURVE = {
	idle: 45,
	t1: 55, t2: 65, t3: 75, t4: 85, t5: 90,
	emerg: 95, emerg_rel: 90,
	l0: 25, l1: 30, l2: 40, l3: 50, l4: 60, l5: 70, e: 100,
	cap: 100, trim: 0, gain: 1, hyst: 3, dwell: 5, dead: 0, iv: 1,
}

/** The panel now reads ONE unified Pro state. Keep the existing FanState-shaped
 *  fixtures: project them into ProFanState so every assertion below stays
 *  meaningful without rewriting the whole suite. */
const toPro = (f: FanState): import("@/types").ProFanState => ({
	mode: "curve",
	target_c: 45,
	targets: [35, 45, 50],
	duty_pct: f.level ?? null,
	temp_c: f.pkg_temp_c ?? null,
	level_read: f.level_read,
	pkg_temp_read: f.pkg_temp_read,
	curve: f.curve ?? null,
	curve_active: f.pfand_active === true,
	skeleton_pct: null,
	delivered_pct: null,
	live: null,
	live_fresh: false,
	reachable: null,
	floor_c: null,
	ownership: { ladder: f.pfand_active === true, target: false, timer: true },
	health: f.health ?? "ok",
	pfand_active: f.pfand_active === true,
	target_active: false,
	profile_timer_active: true,
	ladder_active: f.pfand_active === true,
	thermal_floor_armed: f.thermal_floor_armed ?? false,
	breaker_open: f.breaker_open ?? false,
	regress_pending: f.regress_pending,
})

/** Build a Pro state where the DYNAMIC controller owns the fan. Target mode is
 *  the case B9 / P0-1 cares about: the legacy ladder writes `/level` + `/mode`,
 *  which would race `pfand-target` for `/dev/pfanctl`, so none of those controls
 *  may reach the DOM. `curve` intentionally stays populated — the merged card
 *  still draws the configured ladder as a reference even while it is not
 *  executing — so "no curve" fallbacks cannot mask a missing gate. */
const targetProState = (): import("@/types").ProFanState => ({
	...toPro(fanState({ curve: CURVE })),
	mode: "target",
	target_c: 45,
	targets: [35, 45, 50],
	curve_active: false,
	ownership: { ladder: false, target: true, timer: false },
	ladder_active: false,
	pfand_active: false,
	target_active: true,
	profile_timer_active: false,
})

const LOW = FAN_DUTIES[0]
const HIGH = FAN_DUTIES[FAN_DUTIES.length - 1]

const fanState = (over: Partial<FanState> = {}): FanState => ({
	pfand_active: false,
	level_read: true,
	level: 60,
	level_label: "60%",
	pkg_temp_read: true,
	pkg_temp_c: 45,
	regress_pending: false,
	curve: null,
	...over,
})

/** Render a specific unified state, bypassing the FanState projection. Waits for
 *  the controller selector — which only mounts once `status === "ready" &&
 *  pro.state` — so assertions never run against the first-paint loading surface. */
const renderProState = async (next: import("@/types").ProFanState) => {
	getProFanState.mockResolvedValue(next)
	renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
	// Both the main panel's selector heading and FanTargetPanel's fieldset
	// legend say "Controller", so wait on all of them rather than a unique one.
	await screen.findAllByText("Controller")
	return screen
}

/** happy-dom does no layout, so the slider's box is all zeroes and every pointer
 *  would land on the same duty. The panel reads the box off the event target, so the
 *  stub has to be on the element itself, not on the prototype. */
const stubBox = (element: Element, left = 0, width = 200) => {
	element.getBoundingClientRect = () =>
		({
			left,
			right: left + width,
			width,
			top: 0,
			bottom: 48,
			height: 48,
			x: left,
			y: 0,
			toJSON: () => ({}),
		}) as DOMRect
}

const renderPanel = (over: Partial<FanState> = {}) => {
	getFanState.mockResolvedValue(fanState(over))
	renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
	return screen.findByRole("slider")
}

beforeEach(() => {
	getFanState.mockReset()
	setFanLevel.mockReset()
	getProFanState.mockReset()
	getProFanState.mockImplementation(async () => toPro(await getFanState()))
	document.documentElement.dir = "ltr"
})

describe("the duty control", () => {
	test("is a slider that reports its range, its value and its value as text", async () => {
		const slider = await renderPanel()

		// The ARIA contract a screen reader needs: the range, the current value, and
		// the same value in the units an operator reads.
		expect(slider.getAttribute("aria-valuemin")).toBe(String(LOW))
		expect(slider.getAttribute("aria-valuemax")).toBe(String(HIGH))
		expect(slider.getAttribute("aria-valuenow")).toBe("60")
		expect(slider.getAttribute("aria-valuetext")).toBe("60%")
		// Focusable, because a slider that cannot be reached by keyboard is not a slider.
		expect(slider.getAttribute("tabindex")).toBe("0")
		expect(slider.getAttribute("aria-disabled")).toBe("false")
	})

	test("moves one duty per arrow key and jumps on Home, End, PageUp and PageDown", async () => {
		const slider = await renderPanel()
		slider.focus()

		fireEvent.keyDown(slider, { key: "ArrowRight" })
		expect(slider.getAttribute("aria-valuenow")).toBe("70")
		fireEvent.keyDown(slider, { key: "ArrowUp" })
		expect(slider.getAttribute("aria-valuenow")).toBe("80")
		fireEvent.keyDown(slider, { key: "ArrowLeft" })
		expect(slider.getAttribute("aria-valuenow")).toBe("70")
		fireEvent.keyDown(slider, { key: "ArrowDown" })
		expect(slider.getAttribute("aria-valuenow")).toBe("60")

		fireEvent.keyDown(slider, { key: "Home" })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(LOW))
		fireEvent.keyDown(slider, { key: "End" })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(HIGH))

		// Page moves by two duties and stops at the ends of the table.
		fireEvent.keyDown(slider, { key: "PageDown" })
		expect(slider.getAttribute("aria-valuenow")).toBe("90")
		fireEvent.keyDown(slider, { key: "PageUp" })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(HIGH))
	})

	test("takes the duty nearest the pointer", async () => {
		const slider = await renderPanel()
		stubBox(slider)

		fireEvent.pointerDown(slider, { clientX: 100 })
		expect(slider.getAttribute("aria-valuenow")).toBe("50")

		fireEvent.pointerDown(slider, { clientX: 0 })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(LOW))

		fireEvent.pointerDown(slider, { clientX: 200 })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(HIGH))
	})

	test("is not rendered at all while the curve daemon owns the fan", async () => {
		// `pfand_active` means the daemon is driving the fan from the curve, so a duty
		// cannot be set by hand. The control used to render disabled — 112px of ladder
		// and a dead button that could never be operated. It is absent now, and the
		// mode switch beside it is the one control that applies. Absence is the
		// assertion: a slider that a screen reader can still land on while nothing it
		// offers can be done is worse than no slider.
		getFanState.mockResolvedValue(fanState({ pfand_active: true }))
		const { container } = renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
		await screen.findByText("Curve running")

		expect(screen.queryByRole("slider")).toBeNull()
		expect(container.querySelector('[role="slider"]')).toBeNull()
		// The way back to a hand-set duty must still be there.
		expect(screen.getByRole("button", { name: /Manual/i })).toBeTruthy()
		// And the panel must say why the control is missing, not just omit it.
		expect(screen.getByText(/Switch to manual before setting a duty by hand/i)).toBeTruthy()
	})

	test("is locked while a write is in flight", async () => {
		// A duty that is being written must not be moved again: two writes racing for
		// one register is the failure the confirm dialog exists to prevent.
		// A write that never answers, so the panel stays busy for the rest of the test.
		const neverAnswers = async () => {
			await new Promise(() => {})
		}
		setFanLevel.mockImplementation(neverAnswers)
		const slider = await renderPanel()

		fireEvent.click(screen.getByRole("button", { name: "Write this duty to the firmware" }))
		fireEvent.click(await screen.findByRole("button", { name: "Confirm" }))

		expect(slider.getAttribute("aria-disabled")).toBe("true")
		fireEvent.keyDown(slider, { key: "ArrowRight" })
		expect(slider.getAttribute("aria-valuenow")).toBe("60")
	})
})

describe("the duty control in a right-to-left document", () => {
	// `main.tsx` sets `document.documentElement.dir` from the locale's direction and
	// wraps the tree in Radix's `DirectionProvider`, so this is the same signal the
	// application gives the page. `ar`, `fa` and `he` are the locales that set it
	// (src/lib/i18n.ts).
	const rtl = () => {
		document.documentElement.dir = "rtl"
	}

	test("mirrors the ladder, so zero percent is at the inline start", async () => {
		rtl()
		const slider = await renderPanel()

		// The markers are placed with a logical property, so the ladder itself mirrors
		// and stays consistent with the scale printed under it.
		const markers = [...slider.querySelectorAll<HTMLElement>("[style]")]
		expect(markers.length).toBeGreaterThan(0)
		for (const marker of markers) {
			expect(marker.getAttribute("style")).toContain("inset-inline-start")
		}
	})

	// The pointer test below was a known failure (direction-blind ladder) and is
	// now a normal assertion.
	//
	// The keyboard test asserts the WAI-ARIA APG Slider Pattern rule: Right
	// increases the value and is NOT mirrored in RTL.
	test("takes the duty at the end the pointer is actually over", async () => {
		rtl()
		const slider = await renderPanel()
		stubBox(slider)

		// The left edge of the ladder is 100 percent in a right-to-left document.
		fireEvent.pointerDown(slider, { clientX: 0 })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(HIGH))

		// And the right edge is zero percent.
		fireEvent.pointerDown(slider, { clientX: 200 })
		expect(slider.getAttribute("aria-valuenow")).toBe(String(LOW))
	})

	test("keeps the APG keyboard direction in RTL (Right = increase)", async () => {
		rtl()
		const slider = await renderPanel()
		slider.focus()

		fireEvent.keyDown(slider, { key: "ArrowRight" })
		expect(slider.getAttribute("aria-valuenow")).toBe("70")
	})
})

describe("the curve editor sheet", () => {
	// The editor moved off the card because twelve numeric fields and a write row
	// were costing ~330px of a card whose job the rest of the time is to show where
	// the fan is. These tests pin the two things that move protects: the editor is
	// reachable, and a stray Escape cannot throw twelve edited fields away.
	const withCurve = () => fanState({ curve: CURVE, pfand_active: true })

	const openSheet = async () => {
		getFanState.mockResolvedValue(withCurve())
		renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
		fireEvent.click(await screen.findByRole("button", { name: "Edit curve" }))
		return screen.findByRole("dialog")
	}

	test("the card no longer holds the fields, and the sheet does", async () => {
		getFanState.mockResolvedValue(withCurve())
		renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
		await screen.findByRole("button", { name: "Edit curve" })

		// Nothing on the card: no write button, no field, no unsaved marker.
		expect(screen.queryByRole("button", { name: "Write this curve to the disk" })).toBeNull()

		fireEvent.click(screen.getByRole("button", { name: "Edit curve" }))
		const sheet = await screen.findByRole("dialog")

		// The full write surface is inside the sheet: the fields, and the row that
		// writes them once a field actually changes.
		expect(within(sheet).getByLabelText("Idle temperature")).toBeTruthy()
		expect(within(sheet).getByText(/Every field is written/)).toBeTruthy()
		expect(within(sheet).queryByRole("button", { name: "Write this curve to the disk" })).toBeNull()
	})

	test("closing with a dirty draft asks before discarding", async () => {
		getFanState.mockResolvedValue(withCurve())
		renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
		fireEvent.click(await screen.findByRole("button", { name: "Edit curve" }))
		await screen.findByRole("dialog")

		// Change one field so the draft is real.
		const idle = screen.getByLabelText("Idle temperature")
		fireEvent.change(idle, { target: { value: "50" } })

		// Escape is the gesture that would silently lose the edit.
		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })

		const confirm = await screen.findByRole("alertdialog")
		expect(within(confirm).getByText("Discard unsaved changes?")).toBeTruthy()

		// "Keep editing" leaves the sheet and the draft in place.
		fireEvent.click(within(confirm).getByRole("button", { name: "Keep editing" }))
		expect(screen.queryByRole("alertdialog")).toBeNull()
		expect(screen.getByRole("dialog")).toBeTruthy()
		expect((screen.getByLabelText("Idle temperature") as HTMLInputElement).value).toBe("50")
	})

	test("a clean sheet closes without asking", async () => {
		getFanState.mockResolvedValue(withCurve())
		renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)
		fireEvent.click(await screen.findByRole("button", { name: "Edit curve" }))
		await screen.findByRole("dialog")

		fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})
})

// ---------------------------------------------------------------------------
// B9 / P1-7: the merged single card. The source-grep guard can count
// `<Card className="col-span-full` and `<PanelHeader`, but FanTargetPanel
// renders through a `Wrapper` variable, so a second CardTitle inside it is
// invisible to a grep. These assertions drive the real DOM instead.
// ---------------------------------------------------------------------------
describe("the merged single card", () => {
	test("has exactly one card title, and no second 'Dynamic tuning' CardTitle", async () => {
		await renderPanel({ curve: CURVE })

		// `CardTitle` is an <h3>. One panel means one h3 card title; the
		// "Live readings" block is an <h4> and is a section label, not a card.
		const cardTitles = screen.queryAllByRole("heading", { level: 3 })
		expect(cardTitles).toHaveLength(1)
		expect(cardTitles[0]?.textContent).toBe("Fan control plane")

		// The embedded FanTargetPanel must not reintroduce its standalone
		// CardTitle. Any "Dynamic tuning" heading would be a second card.
		expect(screen.queryByRole("heading", { name: /Dynamic tuning/i })).toBeNull()
		expect(document.querySelectorAll("h3")).toHaveLength(1)
	})

	test("renders the 'Fan control plane' / '风扇控制平面' main title in embedded mode", async () => {
		await renderPanel({ curve: CURVE })

		// renderWithI18n activates the source locale (`en`), so the macro's
		// English msgid is what reaches the screen. Accept the Chinese catalog
		// value too, so the assertion survives a locale switch in the setup.
		const titles = screen.queryAllByRole("heading", {
			name: /Fan control plane|风扇控制平面/,
		})
		expect(titles).toHaveLength(1)
		expect(titles[0]?.tagName).toBe("H3")
	})

	test("does not claim 'Curve active' before any state has been read", async () => {
		// A pending GET leaves state=null on first paint. The old badge used
		// `pro.state?.mode === "target" ? ... : "Curve active"`, so null was
		// reported as an ACTIVE curve — a claim about a controller that had not
		// even answered yet.
		getProFanState.mockImplementation(() => new Promise(() => {}))
		renderWithI18n(<PlusFanTab grid={false} dataEmpty={false} />)

		await screen.findByText(/Reading the fan state/)
		expect(screen.queryByText("Curve active")).toBeNull()
		expect(screen.queryByText("Dynamic active")).toBeNull()
		// The controller selector itself must stay off the first-paint surface.
		expect(screen.queryByText("Controller")).toBeNull()
	})
})

// P0-1 / B1: in target mode pfand-target is the sole writer. The legacy ladder
// controls POST /level and /mode, which the backend guard still accepts because
// PfandUp() only scans /proc for `pfand`, not `pfand-target`. Every one of those
// controls must therefore be absent from the DOM, not merely disabled.
describe("target mode hides the legacy ladder write controls", () => {
	test("no duty slider, no 'Write this duty' button and no manual mode switch", async () => {
		await renderProState(targetProState())

		// The whole legacy actuator block is gated, so neither the slider nor
		// the button that commits it can be reached by pointer or keyboard.
		expect(screen.queryByRole("slider")).toBeNull()
		expect(screen.queryByRole("button", { name: /Write this duty/i })).toBeNull()
		expect(screen.queryByText(/Write this duty/i)).toBeNull()
		expect(screen.queryByRole("button", { name: /^Manual$/i })).toBeNull()

		// The dynamic controller is still reported as active: hiding the writes
		// must not hide the evidence that something else owns the fan.
		expect(screen.getAllByText(/Dynamic active/).length).toBeGreaterThan(0)
	})

	test("the curve mode default keeps the slider and its write button", async () => {
		// Guard against over-gating: the existing 19 DOM tests use the default
		// curve fixture (pfand_active=false -> manual=true). A gate keyed on
		// `curve_active` would wrongly hide the ladder in manual curve mode.
		const slider = await renderPanel({ curve: CURVE })
		expect(slider).toBeTruthy()
		expect(screen.getByRole("button", { name: /Write this duty/i })).toBeTruthy()
	})

	// B9 also asks target mode to hide the manual curve write ("Edit curve").
	// The main-panel expert has NOT landed that gate yet: EditCurveSheet is
	// still rendered unconditionally inside `{curve ? ...}`. Kept as a real
	// `.todo` with the full assertion in its callback — do NOT weaken it to a
	// positive assertion. Un-todo as soon as the component gates the sheet.
	test("no 'Edit curve' button in target mode", async () => {
		await renderProState(targetProState())
		expect(screen.queryByRole("button", { name: /Edit curve/i })).toBeNull()
		expect(screen.queryByText(/Edit curve/i)).toBeNull()
	})
})
