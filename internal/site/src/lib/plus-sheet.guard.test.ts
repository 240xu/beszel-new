import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { expect, test } from "bun:test"
import { STATIC_LABEL_KEYS } from "@/lib/plus-metrics"

/** `plus-sheet.tsx` cannot be imported here: `@lingui/core/macro` resolves to a babel
 *  plugin that needs `babel-plugin-macros`, which this project does not install. What is
 *  pinned below is the shape that lets a language switch reach the labels: a table built
 *  at import resolves `t` once, while a table built in the component is resolved again on
 *  every render. Only a source read can see the difference from this side of the macro. */
const SHEET = "../components/routes/system/plus-sheet.tsx"

const CSS = "../components/routes/system/plus-extended-card.css"

const read = async () => readFileSync(fileURLToPath(new URL(SHEET, import.meta.url)), "utf8")

const readCss = async () => readFileSync(fileURLToPath(new URL(CSS, import.meta.url)), "utf8")

const occurrences = (source: string, pattern: RegExp) =>
	source
		.split("\n")
		.map((line, index) => ({ line: index + 1, text: line }))
		.filter(({ text }) => pattern.test(text))
		.map(({ line, text }) => `${line}: ${text.trim()}`)

test("the label table is built at render time, so a language switch refreshes it", async () => {
	const source = await read()
	// The map and the lookup that reads it must both sit in a function body, and the
	// component that draws the rows must call that function. A module-level table
	// would leave every label in the locale that was active at import.
	expect(occurrences(source, /^const LABELS: Record<StaticLabelKey, string>/)).toEqual([])
	expect(occurrences(source, /^function labelCopy\(\): Record<StaticLabelKey, string> \{/)).not.toEqual([])
	expect(occurrences(source, /^\tconst LABELS: Record<StaticLabelKey, string> = \{/)).not.toEqual([])
	const build = source.indexOf("function labelCopy()")
	const draw = source.indexOf("const LABELS = labelCopy()")
	expect(build).toBeGreaterThan(-1)
	expect(draw).toBeGreaterThan(build)
})

test("every label stays a literal t call, so extraction still sees it", async () => {
	const source = await read()
	const body = source.slice(source.indexOf("function labelCopy"), source.indexOf("function MetricGroup"))
	const declared = [...body.matchAll(/^\t+"([a-z]+\.[a-z0-9_]+)": t`/gm)].map((match) => match[1])
	expect([...declared].sort()).toEqual([...STATIC_LABEL_KEYS].sort())
})

// Measured on the real compiled stylesheet: the old uniform grid overflowed its
// container at 280px and 320px. The fix is the grouped definition-list layout, and
// the part that must not regress is that a metric label wraps rather than being
// clipped. A clipped label hides which reading it belongs to, which is worse than
// the extra line it costs.
test("metric labels wrap instead of truncating", async () => {
	const source = await read()
	const metricValue = source.slice(source.indexOf("function MetricValue"), source.indexOf("function MetricGroup"))
	expect(occurrences(metricValue, /truncate/)).toEqual([])
	expect(occurrences(metricValue, /leading-snug/)).not.toEqual([])
})

// The four data shapes must stay distinct: a device list is not a scalar grid,
// a thermal bar is not a device row, and NVMe health must not be folded back
// into the lifetime counters.
test("the sheet keeps one layout per data shape", async () => {
	const source = await read()
	expect(occurrences(source, /function DeviceList/)).not.toEqual([])
	expect(occurrences(source, /function ThermalZones/)).not.toEqual([])
	expect(occurrences(source, /function NvmeBody/)).not.toEqual([])
	expect(occurrences(source, /<ThermalZones rows=\{dptf\} \/>/)).not.toEqual([])
	expect(occurrences(source, /<DeviceList rows=\{netall\} \/>/)).not.toEqual([])
	expect(occurrences(source, /<NvmeBody rows=\{nvme\} \/>/)).not.toEqual([])
	expect(occurrences(source, /NVME_HEALTH_KEYS/)).not.toEqual([])
})

// A bar on a fixed scale is only readable if its decision points are on it. Both
// the thermal tracks and the NVMe wear tracks print those thresholds; without
// them the fill is decoration and the reader has to remember where 70 °C or 80 %
// used falls.
test("thermal and wear tracks mark their thresholds", async () => {
	const source = await read()
	expect(occurrences(source, /data-thermal-tick=\{threshold\}/)).not.toEqual([])
	expect(occurrences(source, /data-wear-tick=\{threshold\}/)).not.toEqual([])
})

// The collapsed card used to print every row `previewRows` returned, so a
// many-core host made a "summary" taller than the charts beside it (measured 569px
// vs 340px at 320px wide for a 16-core host). It now leads with one reading and
// caps the band, so the card stays a summary.
test("the collapsed card leads with one reading and caps the rest", async () => {
	const source = await read()
	// PREVIEW_LIMIT is declared just above the component, so start at its comment.
	const card = source.slice(source.indexOf("/** How many readings the collapsed card shows"))
	expect(occurrences(card, /const PREVIEW_LIMIT = 3/)).not.toEqual([])
	expect(occurrences(card, /const \[lead, \.\.\.rest\] = rows/)).not.toEqual([])
	expect(occurrences(card, /rest\.slice\(0, PREVIEW_LIMIT\)/)).not.toEqual([])
	expect(occurrences(card, /Heat first; the full set sits in the drawer by group/)).not.toEqual([])
	// The lead reading must be visibly the lead, not another body-size cell. Its
	// size lives in the stylesheet now: the card is a fixed-height flex column, so
	// an inline text-4xl would have had to fight the frame it sits in.
	const css = await readCss()
	expect(occurrences(card, /className="pxc-hero-num"/)).not.toEqual([])
	expect(css).toMatch(/\.pxc-hero-num\s*\{[^}]*font-size:\s*2\.75rem/)
	// And it is the same 2.75rem the fan card's duty hero uses, so the two cards
	// beside each other carry one optical weight rather than two.
	expect(css).toMatch(/height:\s*var\(--panel-card-h\)/)
	// One controlled sheet: the card owns the state, the corner icon and the
	// labelled CTA both open the same instance, and there is no second trigger.
	expect(occurrences(card, /data-testid="open-extended-metrics"/)).not.toEqual([])
	expect(occurrences(card, /<PlusSheet chartData=\{chartData\} open=\{open\} onOpenChange=\{setOpen\} \/>/)).not.toEqual([])
	expect(occurrences(card, /<SheetTrigger/)).toEqual([])
	// And the card title is a user-facing name, not the fork's branch name.
	expect(occurrences(card, /title=\{t`beszel-new`\}/)).toEqual([])
})
