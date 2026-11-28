import { t } from "@lingui/core/macro"
import { ChevronRightIcon } from "lucide-react"
import { memo, useState, type ReactNode } from "react"
import ChartTimeSelect from "@/components/charts/chart-time-select"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
	cpufreqRows,
	dptfRows,
	FAN_POWER_IS_NOMINAL,
	fanRows,
	fanStepRows,
	formatSpan,
	netRows,
	nvmeRows,
	plusAvailable,
	previewRows,
	wifiRows,
	type MetricRow,
	type RowNote,
	type StaticLabelKey,
} from "@/lib/plus-metrics"
import type { ChartData } from "@/types"
import { ChartCard } from "./chart-card"

/** Translated labels for the rows whose key names a fixed term. `row.key` is the
 *  only discriminator a row needs: rows keyed by a device name — a zone, an
 *  interface, a cpu number — are absent here and fall back to that name. Typed
 *  against `StaticLabelKey`, so a key the sheet fails to cover is a build error
 *  rather than an English string that quietly survives a locale. Built in the
 *  component's render like the fan panel's copy tables: a module-level table
 *  resolved `t` once at import, so switching language later left it behind. */
function labelCopy(): Record<StaticLabelKey, string> {
	const LABELS: Record<StaticLabelKey, string> = {
		"nvme.model": t`Model`,
		"nvme.temp_c": t`Temperature`,
		"nvme.percentage_used_pct": t`Percentage Used`,
		"nvme.available_spare_pct": t`Available Spare`,
		"nvme.unsafe_shutdowns": t`Unsafe Shutdowns`,
		"nvme.media_errors": t`Media Errors`,
		"nvme.power_on_hours": t`Power On Hours`,
		"nvme.power_cycles": t`Power Cycles`,
		"nvme.controller_busy_min": t`Controller Busy (min)`,
		"nvme.critical_comp_time_min": t`Critical Comp Time (min)`,
		"nvme.data_units_read": t`Data Read (cumulative)`,
		"nvme.data_units_written": t`Data Written (cumulative)`,
		"cpufreq.governor": t`Governor`,
		"cpufreq.epp": t`EPP`,
		"cpufreq.pstate_status": t`P-State`,
		"cpufreq.no_turbo": t`No Turbo`,
		"cpufreq.hwp_dynamic_boost": t`HWP Dynamic Boost`,
		"wifi.iface": t`Interface`,
		"wifi.signal_dbm": t`Signal`,
		"wifi.freq_mhz": t`Frequency`,
		"wifi.tx_mbit": t`Transmit Rate`,
		"wifi.retry_delta": t`Retry since previous sample`,
		"fan.set_level_pct": t`Programmed Level`,
		"fan.ec76_pct": t`Applied Duty`,
		"fan.temp_c": t`Temperature`,
		"fan.gov": t`Mode`,
	}

	return LABELS
}

/** The words a qualifier is said in. `plus-metrics.ts` names which qualifier a row
 *  carries and cannot speak here — it is pure and runs where `@lingui/core/macro`
 *  does not resolve — so the two halves meet in this switch. A qualifier it does
 *  not name has no branch, and `default` returns an empty string rather than
 *  rendering `[object Object]` on a screen. */
function noteText(note: RowNote): string {
	switch (note.kind) {
		case "stale":
			return t`stale`
		case "span":
			return t`over ${formatSpan(note.seconds)}`
		case "duty_span":
			return t`duty ${note.from} to ${note.to}`
	}
}

/** One metric as a stacked pair: the label is the quiet part and the value is
 *  what the eye lands on. Reading a wall of `label: value` in a 4-up grid made
 *  every reading the same weight, so an operator scanning for the one number that
 *  matters had to read all of them. A definition list is also the honest markup:
 *  these really are terms and their values. */
function MetricValue({ row }: { row: MetricRow }) {
	const LABELS = labelCopy()
	const label = LABELS[row.key as StaticLabelKey] ?? row.label
	return (
		<div className="min-w-0 rounded-md border border-border/50 bg-muted/30 px-3 py-2.5">
			<dt className="text-xs font-medium leading-snug text-muted-foreground">{label}</dt>
			<dd className="mt-1 flex flex-wrap items-baseline gap-x-1.5 font-mono text-base font-medium leading-tight tabular-nums text-foreground">
				<span className="break-words">{row.value}</span>
				{row.notes?.map((note) => (
					<span key={note.kind} className="font-sans text-xs font-normal text-muted-foreground">
						{noteText(note)}
					</span>
				))}
			</dd>
		</div>
	)
}

/** A run of related readings. `columns` is chosen by the caller from the data's
 *  shape, not applied uniformly: a device list wants wide cells, a handful of
 *  scalars wants narrow ones, and the same 4-up grid for both is what made the
 *  panel read as a dump. */
function MetricGroup({ rows, columns = 2 }: { rows: MetricRow[]; columns?: 2 | 3 | 4 }) {
	const cols = {
		2: "grid-cols-2",
		3: "grid-cols-2 sm:grid-cols-3",
		4: "grid-cols-2 sm:grid-cols-4",
	}[columns]
	return (
		<dl className={`grid gap-2 ${cols}`}>
			{rows.map((row) => (
				<MetricValue key={row.key} row={row} />
			))}
		</dl>
	)
}

/** Device rows carry a name in the label and a compound reading in the value, so
 *  they get a full-width row each: a grid of two would put a long interface name
 *  and its two counters in half a line and truncate both. */
function DeviceList({ rows }: { rows: MetricRow[] }) {
	const LABELS = labelCopy()
	return (
		<dl className="divide-y divide-border/60 overflow-hidden rounded-md border border-border/50">
			{rows.map((row) => {
				const label = LABELS[row.key as StaticLabelKey] ?? row.label
				return (
					<div key={row.key} className="flex items-baseline justify-between gap-4 px-3 py-2 even:bg-muted/20">
						<dt className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={label}>
							{label}
						</dt>
						<dd className="shrink-0 font-mono text-base tabular-nums text-foreground">{row.value}</dd>
					</div>
				)
			})}
		</dl>
	)
}

/** NVMe's twelve fields are two different questions: how healthy the drive is,
 *  and how much work it has done. Stacking them in one eleven-cell grid hid the
 *  health numbers among the cumulative counters, which is backwards for a panel
 *  whose job is to show a failing disk at a glance. */
const NVME_HEALTH_KEYS = new Set([
	"nvme.model",
	"nvme.temp_c",
	"nvme.percentage_used_pct",
	"nvme.available_spare_pct",
	"nvme.media_errors",
	"nvme.critical_comp_time_min",
])

/** Read a zone temperature back out of a formatted reading. Only the bar uses
 *  it: the number in the row stays the number `dptfRows` produced, so a zone the
 *  collector did not report stays `—` and draws no fill. */
function tempOf(value: string | undefined): number | null {
	if (!value) return null
	const match = value.match(/(-?\d+(?:\.\d+)?)\s*°C/)
	if (!match) return null
	const parsed = Number(match[1])
	return Number.isFinite(parsed) ? parsed : null
}

/** Thermal zones as one bar each. The width is a fixed 30–100 °C scale — a
 *  shared reference every zone can be read against, not a re-normalised ranking
 *  that would make a cold zone look as hot as the hottest one. The value is
 *  printed beside the name, so the bar is an aid, never the only carrier. */
const THERMAL_FLOOR_C = 30
const THERMAL_CEILING_C = 100
const THERMAL_WARN_C = 70
const THERMAL_HOT_C = 85

/** A fixed reference is only useful if its thresholds are visible, so the two
 *  decision points are drawn on every track: warm at 70 °C, hot at 85 °C. They
 *  are guides, not data — the fill and the printed value carry the reading. */
function thermalLeft(celsius: number): string {
	return `${((celsius - THERMAL_FLOOR_C) / (THERMAL_CEILING_C - THERMAL_FLOOR_C)) * 100}%`
}

function ThermalZones({ rows }: { rows: MetricRow[] }) {
	return (
		<div className="space-y-2">
			{rows.map((row) => {
				const celsius = tempOf(row.value)
				const fill =
					celsius === null
						? 0
						: Math.min(100, Math.max(0, ((celsius - THERMAL_FLOOR_C) / (THERMAL_CEILING_C - THERMAL_FLOOR_C)) * 100))
				const tone =
					celsius === null
						? "bg-muted-foreground/40"
						: celsius >= THERMAL_HOT_C
							? "bg-destructive"
							: celsius >= THERMAL_WARN_C
								? "bg-warning"
								: "bg-success"
				return (
					<div key={row.key} className="rounded-md border border-border/50 bg-card px-3 py-2.5">
						<div className="flex items-baseline justify-between gap-3">
							<span className="min-w-0 truncate font-mono text-xs text-muted-foreground" title={row.label}>
								{row.label}
							</span>
							<span className="shrink-0 font-mono text-base tabular-nums text-foreground">{row.value}</span>
						</div>
						<div className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="presentation">
							<div className={`h-full rounded-full ${tone}`} style={{ width: `${fill}%` }} />
							{[THERMAL_WARN_C, THERMAL_HOT_C].map((threshold) => (
								<span
									key={threshold}
									data-thermal-tick={threshold}
									className="absolute inset-y-0 w-px bg-popover/80"
									style={{ left: thermalLeft(threshold) }}
									aria-hidden="true"
								/>
							))}
						</div>
					</div>
				)
			})}
		</div>
	)
}

/** The hottest zone, for the summary strip. Hottest is a maximum over the
 *  reported values, not a named zone: a host that renames its DPTF sensors still
 *  gets a correct headline. */
function hottestZone(rows: MetricRow[]): MetricRow | null {
	let best: MetricRow | null = null
	let bestC = Number.NEGATIVE_INFINITY
	for (const row of rows) {
		const celsius = tempOf(row.value)
		if (celsius !== null && celsius > bestC) {
			best = row
			bestC = celsius
		}
	}
	return best
}

/** Read the percentage back out of a formatted reading. The bars are a second
 *  view of the same number the tile prints, never a new measurement: a row the
 *  agent did not report stays `—` and yields no bar. */
function pctOf(value: string | undefined): number | null {
	if (!value) return null
	const match = value.match(/(-?\d+(?:\.\d+)?)\s*%/)
	if (!match) return null
	const parsed = Number(match[1])
	// Kept unclamped: a drive may report wear above 100, and the meter must print
	// that reading rather than quietly cap the number at a healthy-looking 100.
	// Only the drawn width is bounded, which is a property of the bar, not of the
	// measurement.
	return Number.isFinite(parsed) ? parsed : null
}

/** A wear reading, drawn as a bar so the one number that predicts a failure is
 *  legible without reading the grid. `used` fills toward red; `spare` fills toward
 *  green and warns as it empties. */
function WearMeter({ label, value, kind }: { label: string; value: number; kind: "used" | "spare" }) {
	const tone =
		kind === "used"
			? value >= 80
				? "bg-destructive"
				: value >= 60
					? "bg-warning"
					: "bg-success"
			: value <= 10
				? "bg-destructive"
				: value <= 30
					? "bg-warning"
					: "bg-success"
	const thresholds = kind === "used" ? [60, 80] : [10, 30]
	return (
		<div className="rounded-md border border-border/60 bg-card px-3 py-2.5">
			<div className="flex items-baseline justify-between gap-2">
				<span className="text-xs font-medium text-muted-foreground">{label}</span>
				<span className="font-mono text-sm font-medium tabular-nums text-foreground">{value}%</span>
			</div>
			<div className="relative mt-2 h-1.5 overflow-hidden rounded-full bg-muted" role="presentation">
				<div
					className={`h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none ${tone}`}
					style={{ width: `${Math.min(100, Math.max(0, value))}%` }}
				/>
				{thresholds.map((threshold) => (
					<span
						key={threshold}
						data-wear-tick={threshold}
						className="absolute inset-y-0 w-px bg-popover/80"
						style={{ left: `${threshold}%` }}
						aria-hidden="true"
					/>
				))}
			</div>
		</div>
	)
}

function NvmeBody({ rows }: { rows: MetricRow[] }) {
	const LABELS = labelCopy()
	const health = rows.filter((row) => NVME_HEALTH_KEYS.has(row.key))
	const wear = rows.filter((row) => !NVME_HEALTH_KEYS.has(row.key))
	const used = pctOf(health.find((row) => row.key === "nvme.percentage_used_pct")?.value)
	const spare = pctOf(health.find((row) => row.key === "nvme.available_spare_pct")?.value)
	// The two wear numbers are repeated by the meters directly below, so the tile
	// grid drops them when a meter can draw them. A reading the drive omitted
	// keeps its `—` tile: there is nothing to meter, and hiding the absence would
	// turn "unknown" into "healthy".
	const scalars = health.filter(
		(row) =>
			!(
				(used !== null && row.key === "nvme.percentage_used_pct") ||
				(spare !== null && row.key === "nvme.available_spare_pct")
			)
	)
	return (
		<div className="space-y-3">
			<div className="space-y-3">
				{scalars.length > 0 && <MetricGroup rows={scalars} columns={3} />}
				{(used !== null || spare !== null) && (
					<div className="grid gap-2 sm:grid-cols-2">
						{used !== null && <WearMeter label={LABELS["nvme.percentage_used_pct"]} value={used} kind="used" />}
						{spare !== null && <WearMeter label={LABELS["nvme.available_spare_pct"]} value={spare} kind="spare" />}
					</div>
				)}
			</div>
			{wear.length > 0 && (
				<div>
					<h4 className="mb-2 text-xs font-semibold tracking-wide text-muted-foreground">{t`Lifetime counters`}</h4>
					<MetricGroup rows={wear} columns={4} />
				</div>
			)}
		</div>
	)
}

function FanStepTable({ rows }: { rows: ReturnType<typeof fanStepRows> }) {
	return (
		<div className="overflow-hidden rounded-md border border-border/50">
			<Table>
				<TableHeader>
					<TableRow className="bg-muted/40 hover:bg-muted/40">
						<TableHead className="text-xs font-semibold text-muted-foreground">{t`Duty`}</TableHead>
						<TableHead className="text-xs font-semibold text-muted-foreground">
							{FAN_POWER_IS_NOMINAL ? t`Power (firmware nominal)` : t`Power`}
						</TableHead>
					</TableRow>
				</TableHeader>
				<TableBody>
					{rows.map((row) => (
						<TableRow key={row.key}>
							<TableCell className="font-mono tabular-nums">{row.duty}</TableCell>
							<TableCell className="font-mono tabular-nums">{row.power}</TableCell>
						</TableRow>
					))}
				</TableBody>
			</Table>
		</div>
	)
}

/** One headline reading above the section index. Four of them answer the
 *  operator's first question before any scrolling: how hard is the fan working,
 *  how hot is it, how worn is the disk, how good is the link. Labels are row
 *  labels, so this strip adds no untranslated vocabulary. */
interface SummaryItem {
	label: string
	value: string
}

function summaryOf(rows: MetricRow[], labelFor: (row: MetricRow) => string, key: string): SummaryItem | null {
	const row = rows.find((candidate) => candidate.key === key)
	return row ? { label: labelFor(row), value: row.value } : null
}

function SummaryStrip({ items, className }: { items: SummaryItem[]; className?: string }) {
	if (items.length === 0) return null
	// Fill the strip with the cells that actually exist. A fixed four-column
	// grid painted the empty tracks as one large border-coloured block on hosts
	// that report only fan or only thermal data. Three cells also need the last
	// one to span the phone row rather than leave a lone empty half.
	const cols = ["", "grid-cols-1", "grid-cols-2", "grid-cols-3", "grid-cols-2 sm:grid-cols-4"][
		Math.min(items.length, 4)
	] ?? "grid-cols-2 sm:grid-cols-4"
	return (
		<dl className={`grid gap-px overflow-hidden rounded-lg border border-border/60 bg-border/60 ${cols} ${className ?? ""}`}>
			{items.map((item) => (
				<div key={item.label} className="min-w-0 bg-popover px-3 py-2">
					<dt className="truncate text-[0.6875rem] font-medium text-muted-foreground" title={item.label}>
						{item.label}
					</dt>
					<dd
						className="mt-0.5 truncate font-mono text-base leading-tight tracking-tight tabular-nums text-foreground"
						title={item.value}
					>
						{item.value}
					</dd>
				</div>
			))}
		</dl>
	)
}

/** A sheet section is a quiet title and the reading it owns. The sheet keeps the
 *  per-section explanations out of the way: the labels, units and caveats are
 *  carried by the rows themselves. */
function SheetSection({ title, children }: { title: string; children: ReactNode }) {
	return (
		<section className="min-w-0">
			<h3 className="mb-2 text-xs font-semibold text-foreground">{title}</h3>
			<div className="min-w-0">{children}</div>
		</section>
	)
}

const PlusSheet = memo(function PlusSheet({
	chartData,
	open,
	onOpenChange,
}: {
	chartData: ChartData
	open: boolean
	onOpenChange: (open: boolean) => void
}) {
	if (!plusAvailable(chartData.systemStats)) {
		return null
	}

	const records = chartData.systemStats
	const nowSeconds = Math.floor(Date.now() / 1000)
	const fan = fanRows(records, nowSeconds)
	const dptf = dptfRows(records)
	const cpufreq = cpufreqRows(records)
	const nvme = nvmeRows(records)
	const wifi = wifiRows(records)
	const netall = netRows(records)
	const steps = open ? fanStepRows(records) : []

	const LABELS = labelCopy()
	const labelFor = (row: MetricRow): string => LABELS[row.key as StaticLabelKey] ?? row.label
	const hot = hottestZone(dptf)
	const summary = [
		summaryOf(fan, labelFor, "fan.ec76_pct"),
		hot ? { label: t`Thermal Zones`, value: hot.value } : null,
		summaryOf(nvme, labelFor, "nvme.percentage_used_pct"),
		summaryOf(wifi, labelFor, "wifi.signal_dbm"),
	].filter((item): item is SummaryItem => item !== null)

	const thermal: ReactNode = dptf.length > 0 ? (
		<SheetSection title={t`Thermal Zones`}>
			<ThermalZones rows={dptf} />
		</SheetSection>
	) : null
	const nvmeHealth: ReactNode = nvme.length > 0 ? (
		<SheetSection title={t`NVMe Health`}>
			<NvmeBody rows={nvme} />
		</SheetSection>
	) : null
	const cpu: ReactNode = cpufreq.length > 0 ? (
		<SheetSection title={t`CPU Frequency`}>
			<MetricGroup rows={cpufreq} columns={4} />
		</SheetSection>
	) : null
	const wifiBlock: ReactNode = wifi.length > 0 ? (
		<SheetSection title={t`WiFi`}>
			<MetricGroup rows={wifi} columns={2} />
		</SheetSection>
	) : null
	const interfaces: ReactNode = netall.length > 0 ? (
		<SheetSection title={t`All Interfaces`}>
			<DeviceList rows={netall} />
		</SheetSection>
	) : null
	const fanBlock: ReactNode = fan.length > 0 ? (
		<SheetSection title={t`Fan`}>
			<MetricGroup rows={fan} columns={2} />
		</SheetSection>
	) : null
	const firmware: ReactNode = steps.length > 0 ? (
		<SheetSection title={t`Firmware Fan Table`}>
			<FanStepTable rows={steps} />
		</SheetSection>
	) : null

	const left = [thermal, nvmeHealth].filter(Boolean) as ReactNode[]
	const right = [cpu, wifiBlock, interfaces, fanBlock, firmware].filter(Boolean) as ReactNode[]
	const twoColumn = left.length > 0 && right.length > 0

	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			{open && (
				<SheetContent className="h-full w-full overflow-y-auto bg-popover p-0 shadow-xl sm:max-w-4xl [&>[data-slot=sheet-close]]:fixed [&>[data-slot=sheet-close]]:z-30">
					<div className="border-b border-border/60 px-4 pb-4 pt-5 pe-12 sm:px-6">
						<SheetHeader className="gap-1 p-0 text-start">
							<SheetTitle className="text-xl">{t`Extended metrics`}</SheetTitle>
							<SheetDescription>
								{t`Every value beyond the preview card. A reading the agent did not report is absent, not zero.`}
							</SheetDescription>
						</SheetHeader>
						<div className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end">
							<div className="min-w-0 flex-1">
								<SummaryStrip items={summary} />
							</div>
							<ChartTimeSelect className="w-full shrink-0 bg-card sm:w-44" agentVersion={chartData.agentVersion} />
						</div>
					</div>

					<div className="px-4 pb-8 pt-5 sm:px-6">
						{/* Two column groups instead of a section index: thermal and NVMe on
						    the left, the compute and link readings on the right. On a phone
						    the same sections read top to bottom in one column. */}
						<div
							className={`grid gap-x-8 gap-y-6 ${twoColumn ? "lg:grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]" : ""}`}
						>
							{left.length > 0 && (
								<div className="flex min-w-0 flex-col gap-6">{left}</div>
							)}
							{right.length > 0 && (
								<div className="flex min-w-0 flex-col gap-6">{right}</div>
							)}
						</div>
					</div>
				</SheetContent>
			)}
		</Sheet>
	)
})

export default PlusSheet

/** The rows the collapsed card shows, in the order the eye should read them: the
 *  applied duty as the lead, then the hottest thermal zone, NVMe wear and WiFi
 *  signal as the three vitals. A host that reports none of those falls back to
 *  the first section that does have data. */
function cardHeadline(records: ChartData["systemStats"], nowSeconds: number): MetricRow[] {
	const fan = fanRows(records, nowSeconds)
	const zones = dptfRows(records)
	const nvme = nvmeRows(records)
	const wifi = wifiRows(records)
	const hot = hottestZone(zones)
	const rows: MetricRow[] = []
	const push = (row: MetricRow | null) => {
		if (row && !rows.some((candidate) => candidate.key === row.key)) rows.push(row)
	}
	push(fan.find((row) => row.key === "fan.ec76_pct") ?? hot ?? null)
	push(hot)
	push(nvme.find((row) => row.key === "nvme.percentage_used_pct") ?? null)
	push(wifi.find((row) => row.key === "wifi.signal_dbm") ?? null)
	if (rows.length === 0) return previewRows(records, nowSeconds)
	for (const row of previewRows(records, nowSeconds)) {
		if (rows.length >= 1 + PREVIEW_LIMIT) break
		push(row)
	}
	return rows
}

/** How many readings the collapsed card shows before it stops and points at the
 *  sheet. Three fill the band under the lead; a fourth would turn a summary into
 *  a grid and compete with the reading that matters most. */
const PREVIEW_LIMIT = 3

export function PlusChart({ chartData, grid }: { chartData: ChartData; grid: boolean }) {
	const [open, setOpen] = useState(false)
	const records = chartData.systemStats
	const rows = cardHeadline(records, Math.floor(Date.now() / 1000))
	// No snapshot, or a snapshot with nothing in it: a card with a title and no
	// content. The other charts on this page return null rather than draw one.
	if (!plusAvailable(records) || rows.length === 0) {
		return null
	}

	const LABELS = labelCopy()
	const labelFor = (row: MetricRow): string => LABELS[row.key as StaticLabelKey] ?? row.label
	const [lead, ...rest] = rows
	const shown = rest.slice(0, PREVIEW_LIMIT)
	const hidden = rest.length - shown.length
	const cols = ["", "grid-cols-1", "grid-cols-2", "grid-cols-3"][shown.length] ?? "grid-cols-3"

	return (
		<ChartCard
			grid={grid}
			autoHeight
			title={t`Extended metrics`}
			description={t`Thermal zones, per core frequency, NVMe health, WiFi and fan`}
		>
			<div className="flex flex-col gap-3">
				{lead && (
					<div className="min-w-0">
						<div className="truncate text-xs text-muted-foreground" title={labelFor(lead)}>
							{labelFor(lead)}
						</div>
						<div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
							<span className="font-mono text-4xl leading-none tracking-tight tabular-nums text-foreground">
								{lead.value}
							</span>
							{lead.notes?.map((note) => (
								<span key={note.kind} className="text-xs text-muted-foreground">
									{noteText(note)}
								</span>
							))}
						</div>
					</div>
				)}
				{shown.length > 0 && (
					<dl className={`grid divide-x divide-border/60 border-y border-border/60 py-2.5 ${cols}`}>
						{shown.map((row) => (
							<div key={row.key} className="min-w-0 px-3 first:ps-0 last:pe-0">
								<dt className="truncate text-[0.6875rem] text-muted-foreground" title={labelFor(row)}>
									{labelFor(row)}
								</dt>
								<dd
									className="mt-0.5 truncate font-mono text-base leading-tight tabular-nums text-foreground"
									title={row.value}
								>
									{row.value}
								</dd>
							</div>
						))}
					</dl>
				)}
				<div className="mt-auto flex flex-wrap items-center gap-2">
					{hidden > 0 && <p className="text-xs text-muted-foreground">{t`${hidden} more in Extended metrics`}</p>}
					<Button
						type="button"
						variant="outline"
						size="sm"
						className="ms-auto h-10 shrink-0 gap-1.5 text-xs"
						data-testid="open-extended-metrics"
						onClick={() => setOpen(true)}
					>
						{t`Extended metrics`}
						<ChevronRightIcon className="size-3.5" aria-hidden="true" />
					</Button>
				</div>
			</div>
			<PlusSheet chartData={chartData} open={open} onOpenChange={setOpen} />
		</ChartCard>
	)
}
