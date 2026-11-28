import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { FAN_REJECT_CODES } from "@/lib/plus-refusals"

/** `plus-fan-tab.tsx` cannot be imported here: `@lingui/core/macro` resolves to a babel
 *  plugin needing `babel-plugin-macros`, which this project does not install. What this
 *  panel decides was pushed into `plus-fan-view.ts` and is tested there; what is left is
 *  wiring, pinned against the source text of the file owning it. Each rule proves the
 *  component *contains* something -- never that a string reaches a screen. */
const read = async (relative: string) => readFileSync(fileURLToPath(new URL(relative, import.meta.url)), "utf8")

const TAB = "../components/routes/system/plus-fan-tab.tsx"

/** The regress line's body: the only place allowed to decide what an operator is told
 *  about a hand-set duty. Split on the kind test, not the prose, so a wording change
 *  cannot slide a claim into a neighbour's slice. */
const regressArm = (source: string) =>
	source.slice(source.indexOf("function RegressLine"), source.indexOf("function CurveEditor"))

const regressArms = (source: string): { kind: string; text: string }[] => {
	const body = regressArm(source)
	const marks = [...body.matchAll(/if \(regress\.kind === "([a-z_]+)"/g)]
	return marks.map((mark, index) => ({
		kind: mark[1] ?? "",
		text: body.slice(mark.index ?? 0, marks[index + 1]?.index ?? body.length),
	}))
}

const occurrences = (source: string, pattern: RegExp) =>
	source
		.split("\n")
		.map((line, index) => ({ line: index + 1, text: line }))
		.filter(({ text }) => pattern.test(text))
		.map(({ line, text }) => `${line}: ${text.trim()}`)

/** Wording asserting this panel's change is already cooling the machine. `in force`
 *  counts only where a predicate credits a write for the state, or heads a bare value:
 *  the bare substring also matched "it stays in force", a true sentence about a duty the
 *  firmware already holds, which promises no return and claims no write of ours. */
const CLAIMS_IN_FORCE =
	/\bsaved\b|\bapplied\b|running\s+(?:this\s+)?now\b|in progress|生效|已保存|已生效|\b(?:is|are|was|were|now)\s+in\s+force\b|(?:^|[({?,\s])(?:t`|["'`])\s*in\s+force\b/i

/** Promises the fan comes back by itself: only an arm a live deadline reached may say it. */
const PROMISES_A_RETURN = /countdown|reverts?\s|comes?\s+back|starts?\s+a\s+fresh/i

/** The two outcome tables: the only place a claim that something is running may be
 *  written down, and only for the applied arm. */
const stripOutcomeTables = (source: string) =>
	source.replace(/const OUTCOME_TEXT[^=]*= \{[^}]*\}/, "").replace(/const OUTCOME_BADGE[^=]*= \{[^}]*\}/, "")

const tableBody = (source: string, table: string): string =>
	source.match(new RegExp(`const ${table}[^=]*= \\{([^}]*)\\}`))?.[1] ?? ""

const tableEntry = (source: string, table: string, key: string): string => {
	const block = source.match(new RegExp(`const ${table}[^=]*= \\{([^}]*)\\}`))?.[1] ?? ""
	const entry = block.match(new RegExp(`${key}:\\s*(t\`[^\`]*\`|"[^"]*")`))?.[1] ?? ""
	return entry.replace(/^t`|`$/g, "")
}

test("the badge and the sentence are looked up by outcome kind, so no arm can reach another's", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /OUTCOME_BADGE\[outcome\.kind\]/)).not.toEqual([])
	expect(occurrences(source, /OUTCOME_TEXT\[outcome\.kind\]/)).not.toEqual([])
})

test("a write no daemon is running is never described with wording that means it is running", async () => {
	const source = await read(TAB)
	expect(tableEntry(source, "OUTCOME_BADGE", "pending_restart")).not.toMatch(CLAIMS_IN_FORCE)
	expect(tableEntry(source, "OUTCOME_TEXT", "pending_restart")).not.toMatch(CLAIMS_IN_FORCE)
	// The reverse, or the pair above proves nothing. The sentence carries the claim;
	// the badge is a bare value, which this rule reads off a predicate rather than off
	// the head of a literal, so it is pinned by existing instead of by the pattern.
	expect(tableEntry(source, "OUTCOME_TEXT", "applied")).toMatch(CLAIMS_IN_FORCE)
	expect(tableEntry(source, "OUTCOME_BADGE", "applied")).not.toBe("")
})

test("a pending write leaves the operator an outlet, and the outlet takes the confirm step", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /outcome\.needsRestart\s*&&/)).not.toEqual([])
	expect(occurrences(source, /Restart the curve daemon/)).not.toEqual([])
	// The outlet used to be mode "auto", which maps to `systemctl start` — a no-op
	// on a running unit, so the button did nothing in exactly the case it existed
	// for. It must now ask for a restart.
	expect(occurrences(source, /onRestart=\{\(\) => setArmed\(\{ kind: "restart" \}\)\}/)).not.toEqual([])
	expect(occurrences(source, /onRestart=\{\(\) => setArmed\(modeIntent\("auto"\)\)\}/)).toEqual([])
})

test("a daemon change that succeeded and one that failed both reach a sentence", async () => {
	// The banner is written from one settled value, so an outlet that was taken and
	// worked leaves "Awaiting restart" nowhere on the screen.
	const source = await read(TAB)
	for (const table of ["OUTCOME_TEXT", "OUTCOME_BADGE"]) {
		expect(tableEntry(source, table, "daemon_running")).not.toBe("")
		expect(tableEntry(source, table, "daemon_stopped")).not.toBe("")
	}
	expect(tableEntry(source, "OUTCOME_TEXT", "daemon_running")).not.toBe(
		tableEntry(source, "OUTCOME_TEXT", "daemon_stopped")
	)
	expect(tableEntry(source, "OUTCOME_TEXT", "daemon_stopped")).not.toMatch(CLAIMS_IN_FORCE)
	expect(tableBody(await read(TAB), "OUTCOME_BADGE")).toContain("pending_restart")
})

test("the banner is never written behind a test on a result that may be missing", async () => {
	// A gate like `if (result)` is how a completed restart leaves the previous
	// banner claiming a restart is still owed: nothing arrives to replace it.
	const source = await read(TAB)
	expect(occurrences(source, /if \(result\)|result\s*&&|result\?\./)).toEqual([])
	expect(occurrences(source, /fanWriteSettled\(/)).not.toEqual([])
	expect(occurrences(source, /setOutcome\(settled\.outcome\)/)).not.toEqual([])
	expect(occurrences(source, /fanWriteRefused\(/)).not.toEqual([])
})

test("a hot package and an unreadable sensor do not share a sentence", async () => {
	const source = await read(TAB)
	const hot = tableEntry(source, "REFUSAL_TEXT", "package_too_hot")
	const sensor = tableEntry(source, "REFUSAL_TEXT", "temperature_unknown")
	expect(hot).not.toBe(sensor)
	expect(sensor).not.toMatch(/too hot|at or above|emergency edge|let it cool/i)
	expect(hot).not.toMatch(/check the sensor/i)
	expect(hot).not.toBe("")
	// Both now name a remedy, and the remedies are not each other's.
	expect(hot).toMatch(/cool|emerg/i)
	expect(sensor).toMatch(/sensor/i)
})

test("every refusal the server can raise has a sentence of its own", async () => {
	const source = await read(TAB)
	const keys = new Set([...source.matchAll(/^\t+([a-z_]+):\s*t`/gm)].map((m) => m[1]))
	for (const code of FAN_REJECT_CODES) {
		expect(keys.has(code)).toBe(true)
	}
	expect(keys.has("unclassified")).toBe(true)
	expect(keys.has("unrecognised")).toBe(true)
})

test("the sentence shown when no reason is named asserts nothing about the fan", async () => {
	const source = await read(TAB)
	const bare = tableEntry(source, "REFUSAL_TEXT", "unclassified")
	expect(bare).not.toBe("")
	expect(bare).not.toMatch(/reached the fan|nothing was written|left alone|in force/i)
	expect(bare).not.toBe(tableEntry(source, "REFUSAL_TEXT", "unrecognised"))
})

test("a refusal is classified once, by code, and never by the status it arrived on", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /fanWriteRefused\(|fanRefusal\(/)).not.toEqual([])
	expect(occurrences(source, /err\.status|view\.status|\.status\s*[<>=]/)).toEqual([])
})

test("a countdown exists only where a deadline produced one", async () => {
	const source = await read(TAB)
	// The raw field is the panel's to misread; the decision belongs to the module.
	expect(occurrences(source, /regress_at/)).toEqual([])
	expect(occurrences(source, /fanRegressView\(/)).not.toEqual([])
	expect(occurrences(source, /regress\.kind === "counting_down"/)).not.toEqual([])
	// Nothing on record, and a deadline lost to an agent restart, are the same bytes --
	// and a duty set before that restart is still in force, because it lives in the
	// firmware and not in the agent. The arm that rendered nothing therefore left a
	// possibly-held duty invisible, which is the whole failure.
	expect(occurrences(regressArm(source), /return null/)).toEqual([])
	expect(occurrences(source, /cannot see it/)).not.toEqual([])
	expect(occurrences(source, /no deadline/)).not.toEqual([])
	expect(occurrences(source, /cannot say when it ends/)).toEqual([])
	// Only an arm a live deadline reached may promise the fan returns by itself. This
	// replaces a pin on the phrase `a7680f0` deleted, and is not a request to put it back:
	// it promised a countdown ending in a return to the curve, but the regress now
	// declines to write, so it promised a revert no code performs -- zero was never an
	// automatic handover, and "automatic" is the physical error in it. The invariant
	// outlives the sentence; the sentence does not come back.
	const arms = regressArms(source)
	const kinds = arms.map((arm) => arm.kind)
	expect(kinds).toContain("counting_down")
	expect(kinds).toContain("no_deadline")
	const undated = arms.filter((arm) => arm.kind !== "counting_down")
	expect(occurrences(undated.map((arm) => arm.text).join("\n"), PROMISES_A_RETURN)).toEqual([])
})

test("no fan write is dispatched from this panel by hand", async () => {
	// The confirm flag is asserted against the request in plus-fan-view.test.ts. What
	// holds here is that no second route out exists, where a flag could be chosen.
	const source = await read(TAB)
	expect(occurrences(source, /\bsetFanLevel\(|\bsetFanMode\(|\bsaveCurve\(/)).toEqual([])
	expect(occurrences(source, /\bfetch\(/)).toEqual([])
	expect(occurrences(source, /,\s*false\b/)).toEqual([])
	expect(occurrences(source, /confirm:\s*false/)).toEqual([])
})

test("the duty shown as current is the one the server published", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /fanLevelLabel\(state\)/).length).toBeGreaterThanOrEqual(2)
	// A second label implementation would let a retuned firmware table disagree with this panel.
	expect(occurrences(source, /\blevelLabel\(/)).toEqual([])
	// Narrow to duty labels. A bare \w*label was catching the curve plot's
	// aria-label variable, which has nothing to do with fan duty.
	expect(occurrences(source, /(?:const|function)\s+\w*level\w*label/i)).toEqual([])
	expect(occurrences(source, /(?:const|function)\s+dutyLabel/i)).toEqual([])
})

test("the panel reads the outcome, not the raw write result", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /fanWriteSettled\(|fanWriteOutcome\(/)).not.toEqual([])
	expect(occurrences(source, /\.applied\b/)).toEqual([])
	expect(occurrences(source, /needs_pfand_restart/)).toEqual([])
})

test("the armed panel always has a way out", async () => {
	// One panel now, so one armed dialog. The count dropped from 2 when the fan and
	// the curve card merged; what must not drop is the escape hatch itself, and
	// every dialog in the file must still take a cancel callback.
	const source = await read(TAB)
	expect(occurrences(source, /onCancel=\{\(\) => setArmed\(null\)\}/).length).toBeGreaterThanOrEqual(1)
	expect(occurrences(source, /onCancel:\s*\(\) => void/)).not.toEqual([])
	// A dirty curve draft opens a second dialog, and that one needs a way out too.
	expect(occurrences(source, /Keep editing/)).not.toEqual([])
})

test("no wording that claims a write is running exists outside the two outcome tables", async () => {
	// Without this a ternary can hand the in-force badge to the pending arm unread.
	expect(occurrences(stripOutcomeTables(await read(TAB)), CLAIMS_IN_FORCE)).toEqual([])
})

test("no two refusals share a sentence in this panel either", async () => {
	const values = [...tableBody(await read(TAB), "REFUSAL_TEXT").matchAll(/t`([^`]*)`/g)].map((m) => m[1])
	expect(values).toHaveLength(15)
	expect(new Set(values).size).toBe(values.length)
})

test("the panel never names a write route, so a confirm flag cannot be chosen at a call site", async () => {
	expect(occurrences(await read(TAB), /\bsetFanLevel\b|\bsetFanMode\b|\bsaveCurve\b/)).toEqual([])
})

test("the thermal floor the agent reports renders its own badge", async () => {
	// The hold arrives on the fan state as its own boolean, so the badge is not
	// bound to a write outcome and can surface while no write is in the air.
	expect(occurrences(await read(TAB), /state\.thermal_floor_armed\s*===\s*true/)).not.toEqual([])
	expect(occurrences(await read(TAB), /t`Thermal guard holding`/)).not.toEqual([])
})

test("the countdown the module computed reaches the arm that renders it", async () => {
	// The counting arm alone may carry a countdown: a live deadline produced one,
	// and the pin above keeps the word out of every other arm.
	const source = await read(TAB)
	expect(occurrences(source, /\{regress\.countdown\}/)).not.toEqual([])
})

test("the offline and refusal lines reach a reader as alerts, not as silent text", async () => {
	// A failed write is announced: the offline line, a duty refusal and a curve
	// refusal are the three places a screen reader has to hear the failure.
	const source = await read(TAB)
	expect(occurrences(source, /role="alert"/).length).toBeGreaterThanOrEqual(3)
})

test("a duty that could not be read says so where the reading is shown", async () => {
	const source = await read(TAB)
	// The lead reading now reports either failed read from one block, so the guard
	// pins the predicate and the two sentences rather than the old `&&` shape.
	expect(occurrences(source, /!state\.level_read \|\| !state\.pkg_temp_read/)).not.toEqual([])
	expect(occurrences(source, /!state\.level_read\b/)).not.toEqual([])
	expect(occurrences(source, /could not be read; the fan's present duty is unknown/)).not.toEqual([])
	expect(occurrences(source, /The package temperature could not be read\./)).not.toEqual([])
})

// An "unreadable answer" banner says the write may be in force. A later successful
// read replaces that guess with knowledge, so the banner has to go without waiting
// for another write. It also has to key on the real success state ("ready"), which
// this asserts alongside the effect's presence.
test("the unreadable banner is cleared by a successful read", async () => {
	const source = await read(TAB)
	// One panel now, so one effect. Two was the count while the fan card and the
	// curve card each polled on their own timer; merging them is what makes a
	// stale reading unable to reach only half of the surface.
	expect(occurrences(source, /status === "ready"\) setUnreadable\(false\)/)).toHaveLength(1)
	expect(occurrences(source, /status === "ok"\) setUnreadable/)).toEqual([])
})

// The curve editor used to open twelve numeric inputs at once, which made the
// card 1415px tall at 320px wide for an operator who usually only wants to read
// the curve. It is a <details> now (measured 238px collapsed).
//
// Two things must not regress with it: the fold must stay uncontrolled, so a dirty
// draft cannot trap the operator in an editor that refuses to close; and the
// unsaved/locked signals must stay on the summary, outside the fold, because a
// closed editor that looks idle while holding uncommitted fan instructions is the
// failure the rest of this panel exists to prevent.
test("the curve editor folds without trapping or hiding its safety signals", async () => {
	const source = await read(TAB)
	const editor = source.slice(source.indexOf("function CurveEditor"), source.indexOf("function ModeSwitch"))

	// Uncontrolled: no `open={...}` prop on the details element.
	expect(occurrences(editor, /<details[^>]*\bopen=/)).toEqual([])
	expect(occurrences(editor, /<details/)).not.toEqual([])

	// The summary carries both signals.
	const summary = editor.slice(editor.indexOf("<summary"), editor.indexOf("</summary>"))
	expect(occurrences(summary, /Unsaved changes/)).not.toEqual([])
	expect(occurrences(summary, /Full-speed backstop fixed/)).not.toEqual([])

	// And the fold itself holds the two field groups. Two uses of the filter are
	// expected: the collapsed summary is drawn from curveBands now, not from the
	// field list, so only the fieldsets still filter it.
	expect(occurrences(editor, /CURVE_FIELDS\.filter/)).toHaveLength(2)
	expect(occurrences(editor, /group === "temperature"/)).not.toEqual([])
	expect(occurrences(editor, /group === "duty"/)).not.toEqual([])
})

// Design doctrine: a tinted bar on one edge only is a generated-UI tell, and it
// puts the whole severity signal in colour a colour-blind reader does not get.
// Every status surface now carries a uniform hairline border and a severity icon
// beside its heading, so the signal survives greyscale.
test("status surfaces are not one-sided colour bars", async () => {
	const source = await read(TAB)

	// No one-sided accent borders anywhere in the panel.
	expect(occurrences(source, /border-[sle]-4/)).toEqual([])
	expect(occurrences(source, /border-inline-(start|end)-\d/)).toEqual([])

	// The tone map carries a uniform border on every side.
	const tone = source.slice(source.indexOf("const STATUS_TONE"), source.indexOf("const CHIP_TONE"))
	expect(occurrences(tone, /\bborder\b/)).not.toEqual([])
	expect(occurrences(tone, /border-s-/)).toEqual([])

	// Severity is a shape too, not only a colour: one glyph per tone.
	const icons = source.slice(source.indexOf("const STATUS_ICON"), source.indexOf("const STATUS_TONE"))
	for (const tone of ["success", "warning", "danger", "info"]) {
		expect(occurrences(icons, new RegExp(`${tone}: \\w+Icon`))).not.toEqual([])
	}
	// And the glyph is rendered next to the heading text, not instead of it.
	expect(occurrences(source, /<StatusGlyph tone=/)).not.toEqual([])
})

// The summary draws the curve as a step outline, not a joined line: WantFor holds
// each duty until the package crosses the next edge and then jumps, so a ramp
// would describe hardware behaviour that does not exist. The shape also has to be
// announced in words, because an unlabelled graph is invisible to a screen reader.
test("the drawn curve is a labelled step outline, not a ramp", async () => {
	const source = await read(TAB)
	const plot = source.slice(source.indexOf("function CurvePlot"), source.indexOf("function CurveEditor"))

	expect(occurrences(plot, /curvePath\(curve\)/)).not.toEqual([])
	expect(occurrences(plot, /role="img"/)).not.toEqual([])
	expect(occurrences(plot, /aria-label=\{label\}/)).not.toEqual([])
	expect(occurrences(plot, /<title>\{label\}<\/title>/)).not.toEqual([])
})

// `idle` is the bottom TEMPERATURE edge, not a duty. WantFor compares it against
// tempC (`case tempC <= c.Idle: return c.L0`) and Validate orders it first in the
// strictly-increasing chain IDLE < T1 < ... < EMERG. The editor derived "is this
// Celsius" from `key.startsWith("t")`, which is false for `idle`, so it rendered a
// percent box with a 0..100 maximum for a field that wants degrees. An operator
// typing 45 into it would have set the idle edge to 45 degrees while the panel
// said 45 percent.
test("the idle edge is edited as a temperature, not a duty", async () => {
	const source = await read(TAB)

	// In the field table it must sit in the temperature group.
	const fields = source.slice(source.indexOf("const CURVE_FIELDS"), source.indexOf("const CURVE_CARRIED"))
	expect(occurrences(fields, /key: "idle", group: "temperature"/)).not.toEqual([])
	expect(occurrences(fields, /key: "idle", group: "duty"/)).toEqual([])

	// And the unit predicate must treat it as Celsius.
	expect(occurrences(source, /key\.startsWith\("t"\) \|\| key === "idle"/)).not.toEqual([])
})

// Number("") is 0, so the original one-liner turned a cleared curve field into a
// real zero the moment the operator emptied the box. Zero is refused for L0
// ("must be at least the floor below which the firmware stops the fan") and breaks
// the strictly-increasing edge chain, so the draft became unwritable while the
// panel still showed an empty field.
test("clearing a curve field does not silently store a zero", async () => {
	const source = await read(TAB)
	// CurveEditor is the last of the three components, so it runs to the end.
	const editor = source.slice(source.indexOf("function CurveEditor"))
	expect(occurrences(editor, /Number\(e\.target\.value\)\)/)).toEqual([])
	expect(occurrences(editor, /if \(next === ""\) return/)).not.toEqual([])
	expect(occurrences(editor, /Number\.isFinite\(parsed\)/)).not.toEqual([])
})

// "Stale" means the panel is still showing a real last reading while the poll
// retries. Marking that as an assertive alert makes a flaky sensor interrupt a
// screen-reader operator on every error -> ready -> error flap. Only the state
// with no reading behind it earns role="alert".
test("a stale read is announced politely, not as an interruption", async () => {
	const source = await read(TAB)
	const problem = source.slice(source.indexOf("function ReadProblem"), source.indexOf("function PanelHeader"))
	expect(occurrences(problem, /role=\{stale \? "status" : "alert"\}/)).not.toEqual([])
	expect(occurrences(problem, /aria-live=\{stale \? "polite" : undefined\}/)).not.toEqual([])
})

// The two fan cards each called `useFanState()` on their own 10s timer. That was
// two requests per interval for one server-side reading, and no guarantee the two
// panels agreed about `stale` -- one could show a fresh duty while the other showed
// the stale banner for the same poll. They are one component now, so there is
// exactly one poller and one source of truth. A second `useFanState()` reappearing
// here is a regression even if it looks harmless.
test("the fan surface polls once, not once per card", async () => {
	const source = await read(TAB)
	// The Pro control plane fetches once, through `useProFanState()`. A second
	// poller of any kind reappearing here is a regression: two responses sampled
	// at different instants would let the duty, temperature and mode contradict
	// each other on the same screen.
	expect(occurrences(source, /= useProFanState\(\)/)).toHaveLength(1)
	expect(occurrences(source, /= useFanState\(\)/)).toEqual([])
	expect(occurrences(source, /= useFanWrite\(/)).toHaveLength(1)
	// One Card, one PanelHeader: the merged surface must not have kept a second
	// header to introduce the same subject twice.
	expect(occurrences(source, /<Card className="col-span-full/)).toHaveLength(1)
	expect(occurrences(source, /<PanelHeader/)).toHaveLength(1)
})

// ---------------------------------------------------------------------------
// B9 / P0-2 / P0-3 / P0-1: the things a `<Card>` count can never prove.
// The merged card draws its duty from `proOperatingPoint` (the duty READ BACK
// from the fan, not a predicted step), gates the continuous proportional
// envelope on `curve_active`, and hides every legacy ladder write while the
// dynamic controller owns the fan. Each pin below is against the source text
// of the panel; the DOM suite proves the same claims reach a screen.
// ---------------------------------------------------------------------------
test("the plotted duty is the unified operating point, not the static ladder", async () => {
	const source = await read(TAB)
	// `proOperatingPoint(pro.state)` is the real duty source. A second projection
	// that fell back to `point.dutyPct` would put the predicted step back on the
	// marker while the caption quotes the read-back value.
	expect(occurrences(source, /= proOperatingPoint\(pro\.state\)/)).not.toEqual([])
	expect(occurrences(source, /proPoint=\{proPoint\}/)).not.toEqual([])
	// No fallback to the static operatingPoint's duty for the marker.
	expect(occurrences(source, /const markerDuty = proPoint\?\.dutyPct \?\? null/)).not.toEqual([])
	expect(occurrences(source, /markerDuty = proPoint \? proPoint\.dutyPct :/)).toEqual([])
	// The accessible name and caption must quote the same read-back duty.
	const plot = source.slice(source.indexOf("function CurvePlot"), source.indexOf("function CurveEditor"))
	expect(occurrences(plot, /asking for \$\{proPoint\.dutyPct\} percent/)).not.toEqual([])
	// No static-ladder duty may leak into the spoken label.
	expect(occurrences(plot, /asking for \$\{point\.dutyPct\}/)).toEqual([])
})

test("the continuous envelope is gated on curve_active", async () => {
	const source = await read(TAB)
	// P0-3: without this, target mode (or a stopped pfand) still draws the
	// trim/gain envelope as if the step curve were executing, contradicting
	// the "curve is not driving the fan" line in the same plot.
	expect(occurrences(source, /active=\{pro\.state\?\.curve_active === true\}/)).not.toEqual([])
	const plot = source.slice(source.indexOf("function CurvePlot"), source.indexOf("function CurveEditor"))
	expect(occurrences(plot, /active && !env\.flat/).length).toBeGreaterThanOrEqual(2)
	expect(occurrences(plot, /!active &&/)).not.toEqual([])
})

test("target mode gates the legacy ladder write controls", async () => {
	const source = await read(TAB)
	// P0-1 / B1: `/level` and `/mode` are still accepted by the backend guard
	// in target mode because PfandUp() only scans /proc for `pfand`. The old
	// controls must therefore be behind a mode gate in the panel itself.
	// The mode must come from the UNIFIED state (never the legacy projection's
	// `pfand_active`), and target ownership must actually be tested.
	expect(occurrences(source, /pro\.state\?\.mode \?\? "curve"|pro\.state\?\.mode ===/)).not.toEqual([])
	expect(occurrences(source, /proMode === "target"|mode === "target"|ownership\.target/)).not.toEqual([])
	// The gate may be named (`ladderWritable`), derived from the ownership
	// discriminator (`!dynamicControl`) or written inline (`proMode ===
	// "curve"`). What matters is that a CONDITIONAL RENDER, not an unconditional
	// one, wraps the legacy actuator. Accept any of those spellings so a rename
	// of the local variable cannot let an ungated control back in.
	const gate = /\{(?:ladderWritable|!dynamicControl|proMode === "curve")\s*\?\s*\(/
	expect(occurrences(source, gate)).not.toEqual([])
	// And the duty write button must live INSIDE that conditional block, not
	// beside it: slice from the gate to the end of the left actuator column.
	const gateAt = source.search(gate)
	const actuator = source.slice(gateAt, source.indexOf("<RegressLine", gateAt))
	expect(actuator).not.toBe("")
	expect(occurrences(actuator, /\{t`Write this duty to the firmware`/)).not.toEqual([])
	expect(occurrences(actuator, /<DutyLadder/)).not.toEqual([])
	expect(occurrences(actuator, /<ModeSwitch/)).not.toEqual([])
})

// The "Edit curve" sheet is a manual curve write too. The main-panel expert has
// NOT landed its target-mode gate yet (EditCurveSheet is still unconditional
// inside `{curve ? ...}`). Kept as a real `.todo` with the full assertion in
// its callback rather than a weakened positive pin; un-todo when the component
// gates the sheet on `proMode === "curve"` / `ladderWritable`.
test("target mode also gates the EditCurveSheet manual curve write", async () => {
	const source = await read(TAB)
	expect(occurrences(source, /\{ladderWritable && <EditCurveSheet/)).not.toEqual([])
})
