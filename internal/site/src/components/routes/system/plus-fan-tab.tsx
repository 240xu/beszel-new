import { t } from "@lingui/core/macro"
import { useStore } from "@nanostores/react"
import {
	AlertOctagonIcon,
	ChevronRightIcon,
	AlertTriangleIcon,
	CheckCircle2Icon,
	InfoIcon,
	LoaderCircleIcon,
	LockIcon,
} from "lucide-react"
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react"
import {
	AlertDialog,
	AlertDialogAction,
	AlertDialogCancel,
	AlertDialogContent,
	AlertDialogDescription,
	AlertDialogFooter,
	AlertDialogHeader,
	AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { $router } from "@/components/router"
import { $allSystemsById } from "@/lib/stores"
import { UNKNOWN, fmtCelsius } from "@/lib/plus-metrics"
import { FanTargetPanel } from "@/components/routes/system/fan-target-panel"
import {
	useProFanState,
	toFanState,
	proCurve,
	proOperatingPoint,
	proPlaneTitle,
	proPlaneDescription,
} from "@/lib/pro-fan-state"
import {
	FAN_DUTIES,
	CURVE_BAND_DUTIES,
	curveBands,
	curveAxis,
	curveDutyTicks,
	curveEnvelope,
	curvePath,
	curveTicks,
	curveX,
	operatingPoint,
	fanLevelLabel,
	fanRegressView,
	fanWriteRefused,
	fanWriteSettled,
	issueFanWrite,
	type FanOutcomeKind,
	type FanRefusalKey,
	type FanWrite,
	type FanWriteOutcome,
	type FanWriteSettled,
} from "@/lib/plus-fan-view"
import { cn, hourWithSeconds } from "@/lib/utils"
import type { FanCurve, FanMode, FanState } from "@/types"
import "@/components/routes/system/fan-curve-plot.css"

function outcomeCopy() {
	const OUTCOME_TEXT: Record<FanOutcomeKind, string> & { appliedDuty: string } = {
		applied: t`In force — the fan is running this now.`,
		pending_restart: t`Written to disk. The curve daemon reads this file only at start, so restart it for the change to apply.`,
		// "from the curve on disk" was false the moment a curve was written: pfand
		// sources its file once at start, so a process that is running holds the
		// curve it read then, and the file on disk may already be a newer one that
		// no daemon has seen. Saying "on disk" turned a pending change into an
		// apparent success, on a panel whose whole job is not to do that.
		daemon_running: t`The curve daemon is running on the curve it read when it started. A curve written since then is not in force until it restarts.`,
		daemon_stopped: t`The curve daemon is not running, so it is not driving the fan.`,
		appliedDuty: t`Applied Duty`,
	}

	const OUTCOME_BADGE: Record<FanOutcomeKind, string> & { held: string } = {
		applied: t`In force`,
		pending_restart: t`Awaiting restart`,
		daemon_running: t`Curve running`,
		daemon_stopped: t`Curve stopped`,
		held: t`In force`,
	}

	return { OUTCOME_TEXT, OUTCOME_BADGE }
}

function refusalCopy() {
	const REFUSAL_TEXT: Record<FanRefusalKey, string> = {
		rollback_failed: t`The previous duty could not be restored: the fan is holding one you did not ask for.`,
		write_unconfirmed: t`The fan is not holding the duty that was requested; the old one was put back.`,
		write_failed: t`The fan control device refused the write.`,
		confirm_required: t`The change was not confirmed, so the fan was left alone.`,
		level_not_allowed: t`That duty is not one this firmware accepts.`,
		curve_rejected: t`The curve failed validation and was rejected before anything was written.`,
		pfand_active: t`The curve daemon owns the fan; stop it before setting a duty by hand.`,
		package_too_hot: t`The package is at or above the emergency edge in the curve, so no duty was written. Let it cool, or raise emerg in the curve, before writing again.`,
		temperature_unknown: t`The package temperature could not be read, so no duty was written and the reading cannot be trusted. Check the sensor and the zone it names rather than cooling the machine.`,
		breaker_open: t`Fan control is latched open after repeated failures; nothing was written.`,
		unsupported: t`Fan control is only implemented on Linux.`,
		internal: t`The write did not complete.`,
		unclassified: t`The server refused this without naming a reason, so nothing can be concluded about the fan.`,
		// A body the hub could not read is not a fan refusal. The panel build and the
		// hub disagree about the request shape, so the operator needs to update one of
		// them rather than inspect the fan.
		version_skew: t`This panel and the hub disagree about the request format, so nothing was sent to the fan. Update the hub or reload the page.`,
		unrecognised: t`The server refused this for a reason this build does not know.`,
	}

	return REFUSAL_TEXT
}

const CURVE_FIELDS: Array<{ key: keyof FanCurve; group: "temperature" | "duty"; locked?: boolean }> = [
	// `idle` is the bottom TEMPERATURE edge, not a duty. WantFor compares it to
	// tempC (`case tempC <= c.Idle: return c.L0`) and Validate places it first in
	// the strictly-increasing temperature chain IDLE < T1 < ... < EMERG. Listing
	// it under "duty" put a percent box with a 0..100 maximum next to an operator
	// who needed to type a temperature, and the daemon would have run whatever
	// number landed there as degrees.
	{ key: "idle", group: "temperature" },
	{ key: "l0", group: "duty" },
	{ key: "t1", group: "temperature" },
	{ key: "l1", group: "duty" },
	{ key: "t2", group: "temperature" },
	{ key: "l2", group: "duty" },
	{ key: "t3", group: "temperature" },
	{ key: "l3", group: "duty" },
	{ key: "t4", group: "temperature", locked: true },
	{ key: "l4", group: "duty" },
	{ key: "t5", group: "temperature" },
	{ key: "l5", group: "duty" },
]

const CURVE_CARRIED: Array<keyof FanCurve> = [
	"emerg",
	"e",
	"emerg_rel",
	"cap",
	"trim",
	"gain",
	"hyst",
	"dwell",
	"dead",
	"iv",
]

function armedCopy() {
	const ARMED_TITLE: Record<FanWrite["kind"], string> = {
		level: t`Write this duty to the firmware`,
		mode: t`Change the curve daemon's state`,
		curve: t`Write this curve to the disk`,
		// Restating the consequence is the point: the fan does not stop, but for a
		// moment the daemon is not the process that was driving it.
		restart: t`Restart the curve daemon so it re-reads the curve`,
	}

	return ARMED_TITLE
}

// Every status surface carries a full hairline border. These used to be a 4px
// bar on the inline-start edge only, which is the tinted-side-stripe pattern: it
// stands in for hierarchy the layout never established, and it puts the whole
// severity signal in a colour a colour-blind reader does not get. The border is
// uniform now and `STATUS_ICON` carries the severity as a shape, next to the
// heading text that already says it in words.
/** Severity as a shape. The heading already names it in words; the icon makes it
 *  survive a greyscale screenshot and a colour-blind reader. `aria-hidden` because
 *  it repeats the heading, not because it is decoration. */
const STATUS_ICON = {
	success: CheckCircle2Icon,
	warning: AlertTriangleIcon,
	danger: AlertOctagonIcon,
	info: InfoIcon,
} as const

const STATUS_TONE = {
	success: "border border-success/40 bg-success-muted/60 text-success-text",
	warning: "border border-warning/40 bg-warning-muted/60 text-warning-text",
	danger: "border border-destructive/40 bg-destructive/10 text-destructive-text",
	info: "border border-info/40 bg-info-muted/60 text-info-text",
} as const

const CHIP_TONE = {
	success: "border-transparent bg-success-muted text-success-text",
	warning: "border-transparent bg-warning-muted text-warning-text",
	danger: "border-transparent bg-destructive/10 text-destructive-text",
	info: "border-transparent bg-info-muted text-info-text",
	muted: "border-transparent bg-muted text-muted-foreground",
} as const


function applySettled(
	settled: FanWriteSettled,
	setOutcome: (outcome: FanWriteOutcome | null) => void,
	setRefusal: (refusal: { key: FanRefusalKey; detail?: string } | null) => void,
	setOffline: (offline: boolean) => void,
	setUnreadable: (unreadable: boolean) => void
) {
	if (settled.ok) {
		setOutcome(settled.outcome)
		setRefusal(null)
		setOffline(false)
		setUnreadable(false)
		return
	}
	if (settled.dropBanner) setOutcome(null)
	setOffline(settled.offline)
	setUnreadable(settled.unknown)
	setRefusal(settled.refusal && { key: settled.refusal.key, detail: settled.refusal.detail })
}

function useFanWrite(onSettled: (settled: FanWriteSettled, write: FanWrite) => void) {
	const [busy, setBusy] = useState(false)
	const run = async (write: FanWrite) => {
		setBusy(true)
		try {
			onSettled(fanWriteSettled(await issueFanWrite(write)), write)
		} catch (err) {
			onSettled(fanWriteRefused(write, err), write)
		} finally {
			setBusy(false)
		}
	}
	return { busy, run }
}

/** The curve fields in the order the daemon writes them, so a diff reads like the
 *  file rather than like a JS object. */
const CURVE_ORDER: Array<keyof FanCurve> = [
	"idle",
	"l0",
	"t1",
	"l1",
	"t2",
	"l2",
	"t3",
	"l3",
	"t4",
	"l4",
	"t5",
	"l5",
	"emerg",
	"e",
	"emerg_rel",
	"cap",
	"trim",
	"gain",
	"hyst",
	"dwell",
	"dead",
	"iv",
]

/** What is about to be written.
 *
 *  A curve used to say only "the edited curve", so an operator asked to confirm a
 *  hardware write could not see which of the twelve fields they had changed, or
 *  whether the change was the one they meant. It now lists every field with the
 *  value being replaced, and marks the ones that actually move. Read-only rows are
 *  greyed, because a write sends all 22 fields whatever the form showed. */
function ArmedTarget({ write, before }: { write: FanWrite; before: FanCurve | null }) {
	if (write.kind === "level") return <>{`${write.level}%`}</>
	if (write.kind === "mode") return <>{write.mode === "auto" ? t`Return to the curve` : write.mode === "restart" ? t`Restart the curve daemon` : t`Take manual control`}</>
	if (write.kind === "restart") return <>{t`The curve on disk is re-read by the daemon.`}</>

	const next = write.curve
	return (
		<div className="space-y-2">
			<dl className="grid grid-cols-2 gap-x-4 gap-y-0.5 font-mono text-xs tabular-nums sm:grid-cols-3">
				{CURVE_ORDER.map((key) => {
					const changed = before !== null && before[key] !== next[key]
					return (
						<div key={String(key)} className="flex items-baseline justify-between gap-2">
							<dt className={cn("uppercase", changed ? "text-foreground" : "text-muted-foreground")}>{String(key)}</dt>
							<dd className={cn(changed ? "font-semibold text-foreground" : "text-muted-foreground")}>
								{changed && before !== null ? `${before[key]} → ` : ""}
								{next[key]}
							</dd>
						</div>
					)
				})}
			</dl>
			{before === null && (
				<p className="text-xs text-muted-foreground">{t`No curve was on record, so every field is new.`}</p>
			)}
		</div>
	)
}

function StatusChip({ tone, children }: { tone: keyof typeof CHIP_TONE; children: ReactNode }) {
	return (
		<Badge variant="outline" className={cn("rounded-full px-2.5 py-0.5 text-xs font-semibold", CHIP_TONE[tone])}>
			{children}
		</Badge>
	)
}

function StatusGlyph({ tone }: { tone: keyof typeof STATUS_TONE }) {
	const Icon = STATUS_ICON[tone]
	return <Icon className="size-4 shrink-0" aria-hidden="true" />
}

function StatusBar({
	tone,
	title,
	children,
	action,
}: {
	tone: keyof typeof STATUS_TONE
	title: ReactNode
	children: ReactNode
	action?: ReactNode
}) {
	return (
		<div
			role="status"
			aria-live="polite"
			className={cn(
				"flex flex-col gap-3 rounded-md p-4 sm:flex-row sm:items-center sm:justify-between",
				STATUS_TONE[tone]
			)}
		>
			<div className="min-w-0 space-y-1">
				<p className="flex items-center gap-2 text-sm font-semibold">
					<StatusGlyph tone={tone} />
					{title}
				</p>
				<div className="text-sm opacity-90">{children}</div>
			</div>
			{action}
		</div>
	)
}

function ReadProblem({ stale, onRetry }: { stale: boolean; onRetry: () => void }) {
	// Retrying unmounts this alert, and the browser drops focus to <body> when the
	// focused button disappears. A keyboard user then has to tab from the top of the
	// page to reach the panel again, so hand focus to the retry control's replacement
	// rather than letting it fall on the floor.
	const retryRef = useRef<HTMLButtonElement>(null)
	const handleRetry = useCallback(() => {
		const restoreTo = retryRef.current
		onRetry()
		requestAnimationFrame(() => {
			if (restoreTo?.isConnected) restoreTo.focus()
		})
	}, [onRetry])
	return (
		<div
			// "Stale" is a standing condition, not an interruption: the panel is
			// showing the last reading and the poll will retry in ten seconds. An
			// assertive live region re-announces on every error -> ready -> error
			// flap, so a flaky sensor would talk over the operator indefinitely.
			// Only a state with no reading behind it is worth interrupting for.
			role={stale ? "status" : "alert"}
			aria-live={stale ? "polite" : undefined}
			className={cn(
				"flex flex-col gap-3 rounded-md p-4 sm:flex-row sm:items-center sm:justify-between",
				stale ? STATUS_TONE.warning : STATUS_TONE.danger
			)}
		>
			<div className="min-w-0 space-y-1">
				<p className="flex items-center gap-2 text-sm font-semibold">
					<StatusGlyph tone={stale ? "warning" : "danger"} />
					{stale ? t`Stale` : t`Unavailable`}
				</p>
				<p className="text-sm opacity-90">
					{stale
						? t`The fan state could not be refreshed. Showing the last reading.`
						: t`The fan state could not be read.`}
				</p>
			</div>
			<Button ref={retryRef} className="w-full sm:w-auto" size="sm" variant="outline" onClick={handleRetry}>
				{t`Retry`}
			</Button>
		</div>
	)
}

function ReadingState() {
	return (
		<div
			role="status"
			aria-live="polite"
			className="flex items-center gap-3 rounded-md border border-border bg-muted/30 p-4 text-sm text-muted-foreground"
		>
			<LoaderCircleIcon className="size-4 animate-spin" aria-hidden="true" />
			{t`Reading the fan state…`}
		</div>
	)
}

function PanelHeader({
	title,
	description,
	host,
	right,
}: {
	title: string
	description: string
	host?: string
	right?: ReactNode
}) {
	return (
		<header className="flex flex-col gap-4 border-b border-border pb-5 sm:flex-row sm:items-start sm:justify-between">
			<div className="min-w-0 space-y-1.5">
				<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
					<h3 className="text-card-title font-semibold tracking-tight">{title}</h3>
					{host && <span className="truncate text-sm text-muted-foreground">{host}</span>}
				</div>
				<p className="max-w-prose text-sm text-muted-foreground">{description}</p>
			</div>
			{right && <div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">{right}</div>}
		</header>
	)
}

function RegressLine({ state }: { state: FanState }) {
	const regress = fanRegressView(state, Date.now())
	if (regress.kind === "counting_down") {
		return (
			<p className="text-sm text-muted-foreground">
				{t`A hand-set duty is on record. It stays in force: this agent writes no duty to hand it back, so use Return to the curve.`}{" "}
				<span className="font-mono tabular-nums text-foreground">{regress.countdown}</span>
			</p>
		)
	}
	if (regress.kind === "no_deadline") {
		return (
			<p className="text-sm text-muted-foreground">
				{t`A hand-set duty is on record with no deadline on file. It stays in force: this agent writes no duty to hand it back, so use Return to the curve.`}
			</p>
		)
	}
	// `none` is the normal state: no hand-set duty is on record. It used to print a
	// full sentence about that on every render, which cost 80px on a phone to say
	// nothing happened. The fact still matters though — a duty set before the agent
	// restarted would be driving the fan with nothing here to show it — so it stays
	// reachable behind an icon that costs one line of height instead of four.
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<Button
					size="icon"
					variant="ghost"
					className="size-6 text-muted-foreground"
					aria-label={t`No hand-set duty is on record. One set before an agent restarted would still be driving the fan, and this panel cannot see it.`}
				>
					<InfoIcon className="size-3.5" aria-hidden="true" />
				</Button>
			</TooltipTrigger>
			<TooltipContent className="max-w-80">
				{t`No hand-set duty is on record. One set before an agent restarted would still be driving the fan, and this panel cannot see it.`}
			</TooltipContent>
		</Tooltip>
	)
}

/** The curve as the panel's subject: a step plot, always visible, with the
 *  machine's live operating point marked on it.
 *
 *  Why a step outline and not a ramp: `WantFor` holds each duty until the package
 *  crosses the next edge and then jumps. Six of the seven steps are the only
 *  duties the firmware will ever drive, so a smoothed line would predict numbers
 *  the fan cannot run.
 *
 *  Why the operating point: the panel already reads the package temperature and
 *  the reported duty into separate cells, and the chart did not connect them. The
 *  marker answers the three questions an operator has here — which band am I in,
 *  what does it ask for, how far is the next jump — and doubles as a diagnostic,
 *  because a marker that disagrees with the reported duty means a mis-mapped
 *  sensor or a fan that is not following the curve.
 *
 *  Geometry is a 100x40 box. The aspect is deliberately NOT preserved: this is a
 *  step function, so every segment is horizontal or vertical and stretching cannot
 *  invent a slope the firmware never produces — it only changes how steep a jump
 *  looks, which is the one thing a step chart does not measure. Preserving the
 *  aspect was worse in practice: `max-w-2xl` capped the drawing at 672x269 in a
 *  1183px card (43% dead width) while pinning 269px of height, and on a 320px
 *  screen the same rule collapsed it to 184x74, too short to read a band edge
 *  against. Every stroke is non-scaling, so line weights stay honest either way.
 *  A fixed height now holds at every width. */
const PLOT = { w: 100, h: 40 }

function CurvePlot({
	curve,
	tempC,
	active,
	proPoint,
}: {
	curve: FanCurve
	tempC: number | null
	/** Whether pfand is driving the fan from this curve right now. */
	active: boolean
	/** Unified-state operating point: the duty READ BACK from the fan, plus the
	 *  step-skeleton prediction. Null in target mode (no curve is executing). */
	proPoint?: import("@/lib/pro-fan-state").ProOperatingPoint | null
}) {
	const point = operatingPoint(curve, tempC)
	// The marker must sit on the real duty, not on the static ladder. In target
	// mode there is no executing curve, so no marker is drawn at all.
	// Never fall back to the static ladder: `point.dutyPct` is a prediction,
	// not a read-back. No unified operating point (target mode, or unreadable
	// sensor) means no marker at all.
	const markerDuty = proPoint?.dutyPct ?? null
	const showMarker = proPoint != null

	// The accessible name has to describe the picture it sits on, including the
	// terminal duty. It previously said "rising to {e} at {emerg}" while the path
	// stopped at l5, so a screen-reader user was told a ceiling the sighted chart
	// contradicted. Both are built from the same curve now.
	// J-2: the rulers are aria-hidden to avoid duplicate reading, so the
	// accessible name has to carry their values or a screen reader gets no
	// axis units at all. Computed from the same arrays the drawing uses.
	const labelTicks = curveTicks(curve)
	const labelDuties = curveDutyTicks(curve, { includeTrim: true, heightPx: PLOT.h })
	const axisDescription = t`Temperature ticks ${labelTicks.join(", ")} degrees Celsius. Fan power ticks ${labelDuties.join(", ")} percent.`
	// The accessible name must quote the duty READ BACK from the fan. The static
	// ladder (`point.dutyPct`) is a prediction and would tell a screen reader a
	// different number than the marker the sighted chart shows.
	const curveLabel = proPoint
		? t`Fan curve: ${curve.l0} percent at idle, ${curve.l5} percent up to ${curve.t5} degrees, ${curve.e} percent from ${curve.emerg} degrees. Now ${proPoint.tempC} degrees, asking for ${proPoint.dutyPct} percent.`
		: point
			? t`Fan curve: ${curve.l0} percent at idle, ${curve.l5} percent up to ${curve.t5} degrees, ${curve.e} percent from ${curve.emerg} degrees.`
			: t`Fan curve: ${curve.l0} percent at idle, ${curve.l5} percent up to ${curve.t5} degrees, ${curve.e} percent from ${curve.emerg} degrees.`
	// Concatenate OUTSIDE the t`` template: embedding it would generate two
	// brand-new msgids and leave every locale without a translation, which the
	// i18n completeness test correctly refuses. The catalog sentence stays
	// intact and the rulers still reach the accessible name.
	const label = `${curveLabel} ${axisDescription}`

	const { minC, maxC } = curveAxis(curve)
	const pct = (t: number) => ((t - minC) / (maxC - minC)) * 100
	const y = (duty: number) => PLOT.h - (duty / 100) * PLOT.h
	const emergencyX = curveX(curve, curve.emerg)
	const pointX = point ? curveX(curve, point.tempC) : 0

	// Axis rulers are HTML, never SVG <text>: the plot uses
	// preserveAspectRatio="none" so any glyph inside that box is stretched
	// horizontally by the card's aspect ratio (measured ~11:1 at 1180 px).
	// The ticks are the places the curve can actually change at -- band edges
	// plus the axis ends -- because WantFor has no resolution between them.
	// `thinTicks` removes labels that would collide in a narrow column; the
	// SVG grid still uses the full duty set so no reference line disappears.
	const tempTicks = curveTicks(curve, { minTempGap: 6, widthPx: 420 })
	const dutyTicks = curveDutyTicks(curve, { includeTrim: true, heightPx: PLOT.h })
	const gridDuties = curveDutyTicks(curve, { includeTrim: true })
	const env = curveEnvelope(curve)
	const bands = curveBands(curve)

	// The bubble is placed in percentages of the HTML box, which shares the
	// SVG's 0..100 coordinate system. Flipping it below the dot near the top
	// keeps it inside the card instead of clipping at the ceiling.
	const bubbleX = Math.max(6, Math.min(94, pointX))
	const bubbleTop = y(markerDuty ?? 0) < 14
	const bubbleY = y(markerDuty ?? 0) + (bubbleTop ? 9 : -9)

	return (
		<figure className="fcp-figure min-w-0 rounded-lg border border-border bg-card/40 p-3 sm:p-4">
			<div className="flex gap-2">
				{/* Vertical axis title, rotated bottom-up. Outside the SVG because
				    that box stretches. */}
				<div
					className="flex shrink-0 items-center justify-center"
					style={{ width: "calc(var(--fan-duty-gutter) + 0.5rem)" }}
					aria-hidden="true"
				>
					<span className="whitespace-nowrap text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground [writing-mode:vertical-rl] rotate-180">
						{t`Fan power`}
					</span>
				</div>

				<div className="flex min-w-0 flex-1 flex-col">
					<div className="flex gap-2">
						{/* Duty ruler. `bottom: duty%` uses the SAME numeric mapping
						    as the SVG gridlines, so each label names its line. */}
						<div
							className="relative shrink-0 text-end text-[0.6875rem] tabular-nums text-muted-foreground"
							style={{ height: "var(--fan-plot-h)", width: "var(--fan-duty-gutter)" }}
							aria-hidden="true"
						>
							{dutyTicks.map((duty) => (
								<span
									key={duty}
									className="absolute end-0 -translate-y-1/2 whitespace-nowrap"
									style={{ bottom: `${duty}%` }}
								>
									{duty}
								</span>
							))}
						</div>

						<div className="fcp-plot">
							<svg
								viewBox={`0 0 ${PLOT.w} ${PLOT.h}`}
								preserveAspectRatio="none"
								role="img"
								aria-label={label}
							>
								<title>{label}</title>

								{/* Emergency zone: a faint wash from EMERG to the right edge,
								    so the latch reads as a REGION rather than a lone dash. */}
								<rect
									x={emergencyX}
									y="0"
									width={Math.max(0, PLOT.w - emergencyX)}
									height={PLOT.h}
									className="fcp-emergency-zone"
								/>

								{/* Horizontal grid + vertical band rules: quiet scaffolding. */}
								{gridDuties.map((duty) => (
									<line
										key={`grid-${duty}`}
										x1="0"
										y1={y(duty)}
										x2={PLOT.w}
										y2={y(duty)}
										className="fcp-grid"
										strokeWidth="1"
										vectorEffect="non-scaling-stroke"
									/>
								))}
								<line x1="0" y1={PLOT.h} x2={PLOT.w} y2={PLOT.h} className="fcp-axis" strokeWidth="1" vectorEffect="non-scaling-stroke" />
								{bands.slice(0, -1).map((band) => (
									<line
										key={band.toC}
										x1={pct(band.toC)}
										y1="0"
										x2={pct(band.toC)}
										y2={PLOT.h}
										className="fcp-edge"
										strokeWidth="1"
										vectorEffect="non-scaling-stroke"
									/>
								))}

								{/* All paths share the 0..100 box; scale once so the
								    skeleton and its proportional envelope cannot drift apart. */}
								<g transform={`scale(1 ${PLOT.h / 100})`}>
									{/* The envelope is the CONTINUOUS control law. When the ladder is
									    not driving the fan (target mode, or pfand stopped) it is only
									    a configuration preview -- drawing it as a live curve would
									    claim a controller that is not running. */}
									{active && !env.flat && (
										<>
											<path d={env.area} className="fcp-envelope" strokeWidth="1" vectorEffect="non-scaling-stroke" />
											<path d={env.upper} fill="none" className="fcp-envelope-edge" strokeWidth="1" vectorEffect="non-scaling-stroke" />
											<path d={env.lower} fill="none" className="fcp-envelope-edge" strokeWidth="1" vectorEffect="non-scaling-stroke" />
											<path d={env.delivered} fill="none" className="fcp-delivered" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
										</>
									)}
									{active && !env.flat && (
										<path d={env.skeleton} fill="none" className="fcp-envelope-edge" strokeWidth="0.5" vectorEffect="non-scaling-stroke" opacity="0.5" />
									)}
									{/* env.skeleton === curvePath(curve); keep the direct call so the
									    plot's structure guard can still find the skeleton path. */}
									<path
										d={curvePath(curve)}
										fill="none"
										className="fcp-skeleton"
										strokeWidth="1.5"
										strokeDasharray="3 3"
										vectorEffect="non-scaling-stroke"
										strokeLinejoin="miter"
									/>
								</g>

								{/* Emergency edge sits above the paths. */}
								<line
									x1={emergencyX}
									y1="0"
									x2={emergencyX}
									y2={PLOT.h}
									className="fcp-emergency-line"
									strokeWidth="1.5"
									strokeDasharray="3 2"
									vectorEffect="non-scaling-stroke"
								/>

								{/* Operating point: crosshair + halo + solid dot. The value is
								    printed as an HTML bubble below, not as SVG text. */}
								{point && showMarker && markerDuty !== null && (
									<>
										<line x1={pointX} y1="0" x2={pointX} y2={PLOT.h} className="fcp-crosshair" strokeWidth="1" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
										<line x1="0" y1={y(markerDuty)} x2={PLOT.w} y2={y(markerDuty)} className="fcp-crosshair" strokeWidth="1" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
										<circle cx={pointX} cy={y(markerDuty)} r="4.5" className="fcp-halo" stroke="none" />
										<circle cx={pointX} cy={y(markerDuty)} r="2.4" className="fcp-dot" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
									</>
								)}
							</svg>

							{point && showMarker && markerDuty !== null && (
								<span
									className="fcp-bubble"
									aria-hidden="true"
									style={{
										left: `${bubbleX}%`,
										top: `${bubbleY}%`,
										transform: `translate(${bubbleX > 80 ? "-100%" : "-50%"}, ${bubbleTop ? "0" : "-100%"})`,
									}}
								>
									{`${markerDuty}%`}
								</span>
							)}

							{!active && (
								<span className="fcp-preview-label absolute inset-x-0 top-1/2 -translate-y-1/2 text-center text-[0.6875rem] font-medium uppercase tracking-wide" aria-hidden="true">
									{"— configuration preview —"}
								</span>
							)}
						</div>
					</div>

					{/* Temperature ruler, aligned to the same box the path is drawn in. */}
					<div className="mt-1.5 flex gap-2 text-[0.6875rem] tabular-nums text-muted-foreground" aria-hidden="true">
						<div className="shrink-0" style={{ width: "var(--fan-duty-gutter)" }} />
						<div className="relative h-4 w-full">
							{tempTicks.map((t) => (
								<span
									key={t}
									className={cn("absolute -translate-x-1/2 whitespace-nowrap", t === curve.emerg && "fcp-emerg-tick")}
									style={{ left: `${pct(t)}%` }}
								>
									{t}°
								</span>
							))}
						</div>
					</div>
					<p className="mt-1 flex gap-2 text-[0.6875rem] font-medium uppercase tracking-wide text-muted-foreground">
						<span className="shrink-0" style={{ width: "var(--fan-duty-gutter)" }} />
						<span className="w-full text-center">{t`Temperature`}</span>
					</p>
				</div>
			</div>

			{/* One primary readout, one secondary line. The deviation is a badge
			    rather than another paragraph, and the configuration facts collapse
			    into a single meta strip. */}
			<figcaption className="mt-3 border-t border-border/60 pt-2.5">
				<div className="fcp-readout">
					<span className="fcp-readout-value">
						{proPoint ? `${proPoint.tempC}°C` : (tempC !== null ? `${tempC}°C` : UNKNOWN)}
					</span>
					<span className="text-xs text-muted-foreground">{"CPU"}</span>
					{proPoint ? (
						<>
							<span className="ml-auto font-mono text-sm font-semibold tabular-nums text-foreground">
								{`${proPoint.dutyPct}%`}
							</span>
							<span className="text-xs text-muted-foreground">{t`Fan power`}</span>
							{proPoint.skeletonGap !== null && (
								<span className="fcp-deviation">
									{`${t`Configured step`} ${proPoint.skeletonPct}% · ${proPoint.skeletonGap > 0 ? "+" : ""}${proPoint.skeletonGap}`}
								</span>
							)}
						</>
					) : (
						<p className="text-xs text-muted-foreground">{t`The curve is not driving the fan right now.`}</p>
					)}
				</div>
				<div className="fcp-meta mt-1.5 font-mono text-[0.6875rem] tabular-nums text-muted-foreground">
					<span>
						<span className="sr-only">{t`Temperature edges`}</span>
						{`${curve.idle}°C idle · ${curve.t5}°C last band`}
					</span>
					<span>
						<span className="sr-only">{t`Emergency latch`}</span>
						{t`${curve.emerg}°C latch · releases below ${curve.emerg_rel}°C`}
					</span>
					<span>
						<span className="sr-only">{t`Duties`}</span>
						{t`${curve.l0}% → ${curve.l5}% → ${curve.e}%`}
					</span>
				</div>
				{!active && <p className="mt-1.5 text-xs text-muted-foreground">{t`The curve is not driving the fan right now.`}</p>}
			</figcaption>
		</figure>
	)
}

function CurveEditor({
	curve,
	onChange,
	dirty,
}: {
	curve: FanCurve
	onChange: (curve: FanCurve) => void
	/** The panel holds a draft that is not on disk yet. The collapsed summary has
	 *  to say so, or a closed editor looks like the running curve. */
	dirty: boolean
}) {
	const LOCK_REASON = t`Full-speed backstop: the firmware carries this value, so it is fixed here.`

	const field = (key: keyof FanCurve, locked: boolean) => {
		const name = String(key)
		// `idle` is an edge like t1..t5, so it takes the Celsius treatment. Deriving
		// this from the leading "t" alone is what put a "%" suffix on a temperature.
		const temperature = key.startsWith("t") || key === "idle"
		// The band duties are the L0..L5 fields; `idle` is a temperature edge and
		// every other non-temperature key (emerg, e, cap, ...) is not in this list.
		const banded = !temperature && String(key).startsWith("l")
		const unit = temperature ? "°C" : "%"
		const displayed = key === "idle" ? t`Idle temperature` : `${temperature ? t`Temperature` : t`Duty`} ${name.toUpperCase()}`
		const id = `fan-curve-${name}`
		return (
			<div key={name} className="flex flex-col gap-1.5">
				<div className="flex items-center justify-between gap-2">
					<Label htmlFor={id} className="text-xs font-medium text-muted-foreground">
						{displayed}
					</Label>
					{locked && (
						<span className="inline-flex items-center gap-1 text-xs text-warning-text">
							<LockIcon className="size-3.5" aria-hidden="true" />
							{t`Locked`}
						</span>
					)}
				</div>
				{banded ? (
					// L0..L5 are a closed set, not a range: Validate refuses any duty
					// outside curveBandDuty because floor_of and center_of are keyed on
					// the value. Offering a number box meant the operator could type 33,
					// submit twelve fields, and only then be told the host would not run
					// it. The choice is made here instead.
					<Select
						value={String(curve[key])}
						disabled={locked}
						onValueChange={(value) => onChange({ ...curve, [key]: Number(value) })}
					>
						<SelectTrigger id={id} aria-describedby={`${id}-hint`} className="font-mono tabular-nums">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{CURVE_BAND_DUTIES.map((duty) => (
								<SelectItem key={duty} value={String(duty)}>
									{duty}%
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				) : (
					<div className="relative">
						<Input
							id={id}
							type="number"
							inputMode="numeric"
							min={0}
							max={temperature ? 120 : 100}
							disabled={locked}
							value={curve[key]}
							aria-describedby={`${id}-hint`}
							className="pe-10 font-mono tabular-nums"
							onChange={(e) => {
								// A cleared box is not a zero. Number("") is 0, so the old
								// one-liner silently turned an empty field into a real value
								// the moment it was emptied, and a curve with a zero edge is
								// one the daemon refuses. Leave the stored value alone until
								// there is a number to store.
								const next = e.target.value.trim()
								if (next === "") return
								const parsed = Number(next)
								if (!Number.isFinite(parsed)) return
								onChange({ ...curve, [key]: parsed })
							}}
						/>
						<span
							aria-hidden="true"
							className="pointer-events-none absolute inset-y-0 end-3 flex items-center text-xs text-muted-foreground"
						>
							{unit}
						</span>
					</div>
				)}
				<span id={`${id}-hint`} className="text-xs tabular-nums text-muted-foreground">
					{banded ? t`One of the six duties the daemon can band on` : `0–${temperature ? 120 : 100} ${unit}`}
				</span>
				{locked && <span className="text-xs text-warning-text">{LOCK_REASON}</span>}
			</div>
		)
	}

	// Twelve numeric fields open at once turned the card into a wall of inputs for
	// an operator who usually only wants to confirm what the curve says. The editor
	// collapses to a one-line summary of the curve, and opens on demand.
	//
	// Collapsing must not hide a safety signal, so the summary carries two of them
	// outside the fold: an unsaved draft, and the locked full-speed backstop. A
	// collapsed editor that looked idle while holding uncommitted fan instructions
	// would be the exact failure the rest of this panel is written to avoid.
	// The shape carries the relationships; the label underneath says the same
	// thing in words for a screen reader, and the extreme values in text for
	// anyone who wants the numbers without opening the editor.
	return (
		<div className="flex flex-col gap-5">
			<details className="group rounded-md border border-border">
				{/* `display:flex` on a summary suppresses the native ::marker, so the
				    fold had no open/closed affordance at all and read as a static
				    bordered row. An explicit chevron puts it back, and the focus ring is
				    stated here rather than inherited: the global outline token measures
					1.82:1 on the card in light mode, under the 3:1 a focus indicator needs. */}
				<summary className="group flex cursor-pointer items-center gap-x-2 rounded-md px-3 py-2.5 text-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
					<ChevronRightIcon
						aria-hidden="true"
						className="size-3.5 shrink-0 text-muted-foreground transition-transform group-open:rotate-90 motion-reduce:transition-none"
					/>
					<span className="shrink-0 font-medium">{t`Edit curve`}</span>
					{dirty && (
						<>
							{/* Below sm this was a bare 8px hue dot at 2.63:1 — colour alone,
							    and under contrast. The word is the signal; it costs one
							    wrapping line and survives greyscale. */}
							<span className="shrink-0 rounded-sm bg-warning-muted px-1.5 py-0.5 text-xs text-warning-text">
								{t`Unsaved changes`}
							</span>
						</>
					)}
					{/* The lock note used to be `hidden sm:inline-flex`, so a phone
					    operator never learned the full-speed backstop is fixed. Shortened
					    rather than restored in full: at 280px the long form pushed the row
					    into four lines. */}
					<span className="ms-auto inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground">
						<LockIcon className="size-3" aria-hidden="true" />
						<span className="hidden sm:inline">{t`Full-speed backstop fixed`}</span>
						<span className="sm:hidden">{t`Backstop fixed`}</span>
					</span>
				</summary>
				<div className="border-t border-border p-3">
					<div className="grid gap-5 lg:grid-cols-2">
						<fieldset className="space-y-3">
							<legend className="text-sm font-semibold text-foreground">{t`Temperature`}</legend>
							<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
								{CURVE_FIELDS.filter((entry) => entry.group === "temperature").map((entry) =>
									field(entry.key, entry.locked === true)
								)}
							</div>
						</fieldset>
						<fieldset className="space-y-3">
							<legend className="text-sm font-semibold text-foreground">{t`Duty`}</legend>
							<div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
								{CURVE_FIELDS.filter((entry) => entry.group === "duty").map((entry) =>
									field(entry.key, entry.locked === true)
								)}
							</div>
						</fieldset>
					</div>
					<details className="rounded-md border border-border bg-muted/30 p-3">
						<summary className="cursor-pointer text-sm font-medium">{t`Also written unchanged:`}</summary>
						<dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 font-mono text-xs tabular-nums sm:grid-cols-3">
							{CURVE_CARRIED.map((key) => (
								<div key={String(key)} className="flex justify-between gap-2">
									<dt className="text-muted-foreground">{String(key)}</dt>
									<dd>{curve[key]}</dd>
								</div>
							))}
						</dl>
					</details>
				</div>
			</details>
		</div>
	)
}

/** The curve editor, its write row and its write feedback, in a sheet.
 *
 *  Why a sheet and not the card: twelve numeric fields, a write rule and a
 *  feedback block are the part of this panel an operator touches for a few
 *  minutes a year. They were occupying ~330px of a card whose job the rest of the
 *  time is to answer "where is the fan right now". The card keeps the plot and the
 *  operating point; the edit surface is one deliberate step away.
 *
 *  Closing with an unsaved draft asks first. The sheet is a modal the operator
 *  leaves by pressing Escape or clicking the overlay, which is exactly the kind of
 *  gesture that would otherwise throw away twelve edited fields silently. */
function EditCurveSheet({
	curve,
	draft,
	onChange,
	onDiscard,
	busy,
	outcome,
	offline,
	unreadable,
	refusal,
	retryWrite,
	onWrite,
	onRetry,
	onRestart,
}: {
	curve: FanCurve
	draft: FanCurve | null
	onChange: (curve: FanCurve) => void
	/** Clear the draft and go back to the curve on record. */
	onDiscard: () => void
	busy: boolean
	outcome: FanWriteOutcome | null
	offline: boolean
	unreadable: boolean
	refusal: { key: FanRefusalKey; detail?: string } | null
	retryWrite: FanWrite | null
	onWrite: () => void
	onRetry: (write: FanWrite) => void
	onRestart: () => void
}) {
	const [open, setOpen] = useState(false)
	const [confirmDiscard, setConfirmDiscard] = useState(false)
	const dirty = draft !== null

	const requestClose = (next: boolean) => {
		if (next) {
			setOpen(true)
			return
		}
		if (dirty) {
			setConfirmDiscard(true)
			return
		}
		setOpen(false)
	}

	return (
		<>
			<Button className="shrink-0" size="sm" variant="outline" onClick={() => setOpen(true)}>
				{t`Edit curve`}
			</Button>
			<Sheet open={open} onOpenChange={requestClose}>
				<SheetContent className="h-full w-full overflow-y-auto bg-popover p-4 shadow-xl sm:max-w-lg sm:p-6">
					<SheetHeader className="gap-1 p-0 pe-10 text-start">
						<SheetTitle className="text-xl">{t`Edit curve`}</SheetTitle>
						<SheetDescription>
							{t`Every field is written, including the ones this form does not offer. The daemon reads the file once at start.`}
						</SheetDescription>
					</SheetHeader>

					<div className="mt-5 space-y-5">
						<CurveEditor curve={curve} onChange={onChange} dirty={dirty} />

						{dirty && (
							<div className="flex flex-col gap-3 border-t border-border pt-5">
								<p className="text-sm text-muted-foreground">
									{t`The daemon picks the curve up on its next restart.`}
								</p>
								<div className="flex flex-col gap-2 sm:flex-row sm:justify-end">
									<Button
										className="w-full sm:w-auto"
										size="sm"
										variant="outline"
										disabled={busy}
										onClick={onDiscard}
									>
										{t`Discard changes`}
									</Button>
									<Button
										className="w-full sm:w-auto"
										size="sm"
										variant="destructive"
										disabled={busy}
										onClick={onWrite}
									>
										{t`Write this curve to the disk`}
									</Button>
								</div>
							</div>
						)}

						<WriteFeedback
							outcome={outcome}
							offline={offline}
							unreadable={unreadable}
							refusal={refusal}
							retryWrite={retryWrite}
							onRetry={onRetry}
							onRestart={onRestart}
						/>
					</div>
				</SheetContent>
			</Sheet>

			{confirmDiscard && (
				<AlertDialog open onOpenChange={(next) => !next && setConfirmDiscard(false)}>
					<AlertDialogContent>
						<AlertDialogHeader>
							<AlertDialogTitle>{t`Discard unsaved changes?`}</AlertDialogTitle>
							<AlertDialogDescription>
								{t`Closing the editor now throws away every field you changed. Nothing has been written to disk.`}
							</AlertDialogDescription>
						</AlertDialogHeader>
						<AlertDialogFooter>
							<AlertDialogCancel>{t`Keep editing`}</AlertDialogCancel>
							<AlertDialogAction
								onClick={() => {
									onDiscard()
									setConfirmDiscard(false)
									setOpen(false)
								}}
							>
								{t`Discard changes`}
							</AlertDialogAction>
						</AlertDialogFooter>
					</AlertDialogContent>
				</AlertDialog>
			)}
		</>
	)
}

function ModeSwitch({
	manual,
	busy,
	onAuto,
	onManual,
}: {
	manual: boolean
	busy: boolean
	onAuto: () => void
	onManual: () => void
}) {
	const item =
		"flex flex-1 flex-col items-center justify-center rounded-sm px-4 py-2 text-center transition-colors focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50"
	return (
		<div
			role="group"
			aria-label={t`Mode`}
			className="inline-flex w-full rounded-md border border-border bg-muted/40 p-1 sm:w-auto"
		>
			<button
				type="button"
				aria-pressed={!manual}
				disabled={busy}
				onClick={onAuto}
				className={cn(
					item,
					!manual ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
				)}
			>
				<span className="text-sm font-medium">{t`Auto`}</span>
				{manual && <span className="text-xs opacity-80">{t`Return to the curve`}</span>}
			</button>
			<button
				type="button"
				aria-pressed={manual}
				disabled={busy}
				onClick={onManual}
				className={cn(
					item,
					manual ? "bg-background text-foreground shadow-xs" : "text-muted-foreground hover:text-foreground"
				)}
			>
				<span className="text-sm font-medium">{t`Manual`}</span>
				{!manual && <span className="text-xs opacity-80">{t`Take manual control`}</span>}
			</button>
		</div>
	)
}

function DutyLadder({
	appliedName,
	appliedLabel,
	appliedLevel,
	target,
	disabled,
	onChange,
}: {
	appliedName: string
	appliedLabel: string
	appliedLevel: number | null
	target: number
	disabled: boolean
	onChange: (duty: number) => void
}) {
	const percent = (value: number) => Math.max(0, Math.min(100, value))
	const index = Math.max(0, (FAN_DUTIES as readonly number[]).indexOf(target))

	const move = (event: KeyboardEvent<HTMLDivElement>) => {
		if (disabled) return
		let next = index
		if (event.key === "ArrowRight" || event.key === "ArrowUp") next = Math.min(FAN_DUTIES.length - 1, index + 1)
		else if (event.key === "ArrowLeft" || event.key === "ArrowDown") next = Math.max(0, index - 1)
		else if (event.key === "Home") next = 0
		else if (event.key === "End") next = FAN_DUTIES.length - 1
		else if (event.key === "PageUp") next = Math.min(FAN_DUTIES.length - 1, index + 2)
		else if (event.key === "PageDown") next = Math.max(0, index - 2)
		else return
		event.preventDefault()
		onChange(FAN_DUTIES[next])
	}

	const choose = (event: PointerEvent<HTMLDivElement>) => {
		if (disabled) return
		const track = event.currentTarget
		const rect = track.getBoundingClientRect()
		// Measure the click from the inline-start edge so the mapping follows
		// the writing direction (the right edge in RTL, the left edge in LTR).
		// happy-dom (DOM tests) does not cascade `dir` into computed style, so
		// consult the nearest [dir] attribute as well as the computed style.
		const rtl = track.closest("[dir=rtl]") !== null || getComputedStyle(track).direction === "rtl"
		const at = rtl
			? ((rect.right - event.clientX) / rect.width) * 100
			: ((event.clientX - rect.left) / rect.width) * 100
		let nearest: number = FAN_DUTIES[0]
		for (const duty of FAN_DUTIES) {
			if (Math.abs(duty - at) < Math.abs(nearest - at)) nearest = duty
		}
		onChange(nearest)
	}

	return (
		<div className="space-y-2">
			<div className="flex items-baseline justify-between gap-3 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
				<span>{appliedName}</span>
				<span className="flex items-center gap-2 normal-case">
					{t`Target`}
					<Select value={String(target)} onValueChange={(value) => onChange(Number(value))} disabled={disabled}>
						<SelectTrigger className="h-8 w-24 font-mono text-sm tabular-nums" aria-label={t`Target duty`}>
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{FAN_DUTIES.map((duty) => (
								<SelectItem key={duty} value={String(duty)}>
									{`${duty}%`}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</span>
			</div>
			<div
				role="slider"
				tabIndex={disabled ? -1 : 0}
				aria-label={t`Target duty`}
				aria-valuemin={FAN_DUTIES[0]}
				aria-valuemax={FAN_DUTIES[FAN_DUTIES.length - 1]}
				aria-valuenow={target}
				aria-valuetext={`${target}%`}
				aria-describedby="fan-duty-ladder-context"
				aria-disabled={disabled}
				onKeyDown={move}
				onPointerDown={choose}
				className={cn(
					"relative h-12 w-full rounded-md border border-border bg-background outline-none",
					disabled
						? "opacity-60"
						: "cursor-pointer focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
				)}
			>
				<span id="fan-duty-ladder-context" className="sr-only">
					{`${appliedName}: ${appliedLabel}. ${t`Discrete duty steps; arrow keys move one step, Page Up and Page Down move two.`}`}
				</span>
				{/* Discrete ladder: the firmware takes any of FAN_DUTIES and nothing
				    between them, so the track is drawn as separate rungs rather than
				    a continuous bar. A filled bar read as though 36% were selectable. */}
				<span aria-hidden="true" className="absolute inset-y-2 inset-x-0 flex gap-0.5 overflow-hidden rounded-sm">
					{FAN_DUTIES.map((duty) => (
						<span
							key={duty}
							className={cn(
								"flex-1 rounded-[1px] border",
								duty === target
									? "border-signal bg-signal"
									: (appliedLevel !== null && duty <= appliedLevel)
										? "border-border bg-signal-muted"
										: "border-border/60 bg-muted/40"
							)}
						/>
					))}
				</span>
				{appliedLevel !== null && (
					<span
						aria-hidden="true"
						className="absolute inset-y-1 w-0.5 -translate-x-1/2 rtl:translate-x-1/2 bg-foreground"
						style={{ insetInlineStart: `${percent(appliedLevel)}%` }}
					/>
				)}
				<span
					aria-hidden="true"
					className="absolute -top-1 size-3 -translate-x-1/2 rtl:translate-x-1/2 rotate-45 border border-signal bg-signal"
					style={{ insetInlineStart: `${target}%` }}
				/>
			</div>
			{/* The ruler names the actual ladder rungs, not 0/25/50/75/100: those
			    quarter marks do not exist in FAN_DUTIES, so they put a label under
			    a position no click can land on. */}
			<div className="flex justify-between font-mono text-xs tabular-nums text-muted-foreground">
				{FAN_DUTIES.map((duty) => (
					<span key={duty} className={cn(duty === target && "font-semibold text-foreground")}>
						{duty}
					</span>
				))}
			</div>
		</div>
	)
}

function OutcomeBanner({ outcome, onRestart }: { outcome: FanWriteOutcome; onRestart: () => void }) {
	const { OUTCOME_TEXT, OUTCOME_BADGE } = outcomeCopy()
	const tone = outcome.inForce ? "success" : outcome.needsRestart ? "warning" : "info"
	return (
		<StatusBar
			tone={tone}
			title={OUTCOME_BADGE[outcome.kind]}
			action={
				outcome.needsRestart && (
					<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={onRestart}>
						{t`Restart the curve daemon`}
					</Button>
				)
			}
		>
			{OUTCOME_TEXT[outcome.kind]}
		</StatusBar>
	)
}

// WriteFeedback renders the three ways a write can fail to land: a request that
// never reached the server, a refusal the server named, and the outcome banner.
// The level and curve panels rendered this block twice; keeping one copy means a
// fix to the retry wiring cannot land in only one of them.
function WriteFeedback({
	outcome,
	offline,
	unreadable,
	refusal,
	retryWrite,
	onRetry,
	onRestart,
}: {
	outcome: FanWriteOutcome | null
	offline: boolean
	unreadable: boolean
	refusal: { key: FanRefusalKey; detail?: string } | null
	retryWrite: FanWrite | null
	onRetry: (write: FanWrite) => void
	onRestart: () => void
}) {
	const REFUSAL_TEXT = refusalCopy()
	return (
		<>
			{outcome && <OutcomeBanner outcome={outcome} onRestart={onRestart} />}
			{unreadable && (
				<div
					role="alert"
					className={cn(
						"flex flex-col gap-3 rounded-md p-4 sm:flex-row sm:items-center sm:justify-between",
						STATUS_TONE.warning
					)}
				>
					<p className="flex items-start gap-2 text-sm">
						<StatusGlyph tone="warning" />
						<span>
							{t`The server answered, but this panel could not read the result. The change may be in force; check the current state before writing again.`}
						</span>
					</p>
					{retryWrite && (
						<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={() => onRetry(retryWrite)}>
							{t`Retry`}
						</Button>
					)}
				</div>
			)}
			{offline && (
				<div
					role="alert"
					className={cn(
						"flex flex-col gap-3 rounded-md p-4 sm:flex-row sm:items-center sm:justify-between",
						STATUS_TONE.danger
					)}
				>
					<p className="flex items-start gap-2 text-sm">
						<StatusGlyph tone="danger" />
						<span>{t`The request never reached the server.`}</span>
					</p>
					{retryWrite && (
						<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={() => onRetry(retryWrite)}>
							{t`Retry`}
						</Button>
					)}
				</div>
			)}
			{refusal && (
				<div
					role="alert"
					className={cn(
						"flex flex-col gap-3 rounded-md p-4 sm:flex-row sm:items-center sm:justify-between",
						STATUS_TONE.danger
					)}
				>
					<div className="flex min-w-0 items-start gap-2">
						<StatusGlyph tone="danger" />
						<div className="min-w-0 space-y-1">
							<p className="text-sm">{REFUSAL_TEXT[refusal.key]}</p>
							{refusal.detail && <p className="font-mono text-xs opacity-70">{refusal.detail}</p>}
						</div>
					</div>
					{retryWrite && (
						<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={() => onRetry(retryWrite)}>
							{t`Retry`}
						</Button>
					)}
				</div>
			)}
		</>
	)
}

function ArmedDialog({
	write,
	before,
	busy,
	onFire,
	onCancel,
}: {
	write: FanWrite
	/** The curve currently on record, for the diff. Null when none was readable. */
	before: FanCurve | null
	busy: boolean
	onFire: () => void
	onCancel: () => void
}) {
	const ARMED_TITLE = armedCopy()
	return (
		<AlertDialog open onOpenChange={(open) => !open && onCancel()}>
			<AlertDialogContent>
				<AlertDialogHeader>
					<AlertDialogTitle>{ARMED_TITLE[write.kind]}</AlertDialogTitle>
					<AlertDialogDescription>
						{t`Confirm to write this to the fan control path. There is no undo from this panel.`}
					</AlertDialogDescription>
				</AlertDialogHeader>
				<div className="rounded-md border border-border bg-muted/40 p-3 font-mono text-sm tabular-nums">
					<ArmedTarget write={write} before={before} />
				</div>
				<AlertDialogFooter>
					<AlertDialogCancel autoFocus disabled={busy} onClick={onCancel}>
						{t`Cancel`}
					</AlertDialogCancel>
					<AlertDialogAction
						disabled={busy}
						onClick={(event) => {
							event.preventDefault()
							onFire()
						}}
					>
						{t`Confirm`}
					</AlertDialogAction>
				</AlertDialogFooter>
			</AlertDialogContent>
		</AlertDialog>
	)
}

function modeIntent(mode: FanMode): FanWrite {
	return { kind: "mode", mode }
}

function useFanHost() {
	const page = useStore($router)
	const systems = useStore($allSystemsById)
	if (page?.route !== "system") return undefined
	return systems[page.params.id]?.name ?? page.params.id
}


export function PlusFanTab(_props: { grid: boolean; dataEmpty: boolean }) {
	// One component, one poller. These were two cards side by side in the same
	// grid row, each calling `useFanState()` on its own 10s timer: two requests per
	// interval, and no guarantee that the two panels agreed about `stale`. They
	// also printed the same two numbers twice -- the fan card's lead reading and the
	// curve's operating point are the same fact, one stated and one plotted.
	const [draft, setDraft] = useState<FanCurve | null>(null)
	const [armed, setArmed] = useState<FanWrite | null>(null)
	const [outcome, setOutcome] = useState<FanWriteOutcome | null>(null)
	const [refusal, setRefusal] = useState<{ key: FanRefusalKey; detail?: string } | null>(null)
	const [offline, setOffline] = useState(false)
	const [unreadable, setUnreadable] = useState(false)
	const [retryWrite, setRetryWrite] = useState<FanWrite | null>(null)
	const [targetDuty, setTargetDuty] = useState(60)

	// ONE poller, ONE truth object. The two legacy projections below adapt it
	// to the shapes the tested curve editor / write dialog already expect; no
	// component fetches on its own any more.
	const pro = useProFanState()
	const state = toFanState(pro.state)
	const status = pro.status
	const retry = pro.retry
	const lastUpdated = pro.lastUpdated
	const host = useFanHost()
	const proCurveCfg = proCurve(pro.state)
	const proPoint = proOperatingPoint(pro.state)
	// An unreadable write answer says "the change may be in force". Once a later
	// read succeeds the panel is no longer guessing, so the warning must go even
	// though no second write happened. Without this it stayed up until the next
	// write settled, which is a banner outliving its own claim.
	useEffect(() => {
		if (status === "ready") setUnreadable(false)
	}, [status])
	const written = useFanWrite((settled, write) => {
		applySettled(settled, setOutcome, setRefusal, setOffline, setUnreadable)
		setArmed(null)
		setRetryWrite(settled.ok ? null : write)
		if (settled.ok) {
			// Only a curve write settles a curve draft. Clearing it on a duty write
			// would throw away unsaved curve edits the operator never submitted.
			if (write.kind === "curve") setDraft(null)
			retry()
		}
	})

	const { OUTCOME_BADGE, OUTCOME_TEXT } = outcomeCopy()
	// The legacy ladder controls (auto/manual, duty ladder, write button) may
	// only appear while the STEP CURVE daemon itself owns the fan. In target
	// mode `ownership.ladder` is false, but `pfand_active`/`manual` derived from
	// the legacy projection would still be true-ish and let an operator write
	// /dev/pfanctl behind pfand-target's back.
	const proMode = pro.state?.mode ?? "curve"
	const dynamicControl = proMode === "target" || pro.state?.ownership.target === true
	// Hide the legacy ladder controls ONLY when the dynamic controller owns the
	// fan. Within curve mode BOTH legs are legitimate: auto (pfand drives the
	// step curve) and manual (pfand stopped, operator writes a duty by hand).
	// Requiring `curve_active` here would wrongly hide the manual duty ladder.
	const ladderWritable = !dynamicControl
	const manual = state ? !state.pfand_active : false
	const curve = draft ?? proCurveCfg ?? state?.curve ?? null

	return (
		<Card className="col-span-full min-w-0 p-5 sm:p-6">
			<PanelHeader
				title={proPlaneTitle()}
				host={host}
				description={t`Duty written to the firmware. Nothing writes it back afterwards: the firmware reads zero as zero percent, so returning the fan to its curve is yours to do.`}
				right={
					<>
						<div className="flex flex-wrap gap-1.5 sm:justify-end">
							{state && manual && state.level_read && <StatusChip tone="success">{OUTCOME_BADGE.held}</StatusChip>}
							{state && outcome?.needsRestart && (
								<StatusChip tone="warning">{OUTCOME_BADGE.pending_restart}</StatusChip>
							)}
							{state && state.thermal_floor_armed === true && (
								<StatusChip tone="warning">{t`Thermal guard holding`}</StatusChip>
							)}
							{state && status === "error" && <StatusChip tone="warning">{t`Stale`}</StatusChip>}
							{!state && status === "error" && <StatusChip tone="danger">{t`Unavailable`}</StatusChip>}
						</div>
						<p className="max-w-prose text-right text-xs text-muted-foreground">
							{proPlaneDescription()}
						</p>
						<p className="text-xs text-muted-foreground">
							<span>{t`Updated`}</span>{" "}
							<span className="font-mono tabular-nums text-foreground">
								{lastUpdated ? hourWithSeconds(lastUpdated) : UNKNOWN}
							</span>
						</p>
					</>
				}
			/>

			{/* The controller selector is a section of this ONE control plane,
			    not a second card. Both the step curve and the dynamic loop read
			    the same ProFanState above. */}
			{/* Only render the controller selector once we actually have a state.
			    Its own read/fault surfaces plus the main panel's ReadingState /
			    ReadProblem would otherwise stack 3-4 error banners on first paint. */}
			{status === "ready" && pro.state && (
				<div className="mt-5 rounded-md border border-border bg-muted/20 p-4">
					<div className="mb-3 flex flex-wrap items-center justify-between gap-2">
						<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
							{t`Controller`}
						</p>
						<Badge variant={pro.state.mode === "target" ? "success" : "neutral"} dot>
							{pro.state.mode === "target" ? t`Dynamic active` : t`Curve active`}
						</Badge>
					</div>
					<FanTargetPanel
						embedded
						state={pro.state}
						status={pro.status}
						fault={pro.fault}
						writeFault={pro.writeFault}
						lastUpdated={pro.lastUpdated}
						nowMs={pro.nowMs}
						busy={pro.busy}
						onRetry={pro.retry}
						onSwitch={(mode, targetC) => { void pro.commitMode(mode, targetC) }}
						onDismissWriteFault={pro.clearWriteFault}
					/>
				</div>
			)}

			<div className="space-y-4 py-5">
				{status === "loading" && !state && <ReadingState />}
				{status === "error" && !state && <ReadProblem stale={false} onRetry={retry} />}
				{status === "ready" && !state && (
					<div role="alert" className={cn("rounded-md p-4", STATUS_TONE.danger)}>
						<p className="flex items-center gap-2 text-sm font-semibold">
							<StatusGlyph tone="danger" />
							{t`Unavailable`}
						</p>
						<p className="text-sm opacity-90">{t`No fan state is on record.`}</p>
						<Button className="mt-3 w-full sm:w-auto" size="sm" variant="outline" onClick={retry}>
							{t`Retry`}
						</Button>
					</div>
				)}
				{status === "error" && state && <ReadProblem stale={true} onRetry={retry} />}
				{state && (
					<>
						{(state.health === "failsafe" || state.breaker_open) && (
							<output
								className={cn(
									"flex flex-col gap-2 rounded-md p-3 text-sm sm:flex-row sm:items-center sm:justify-between",
									state.breaker_open ? STATUS_TONE.danger : STATUS_TONE.warning
								)}
							>
								<span className="flex items-start gap-2">
									<StatusGlyph tone={state.breaker_open ? "danger" : "warning"} />
									<span>
										{state.breaker_open
											? t`Fan writes are latched after repeated failures. The last verified duty is held until the control path recovers.`
											: t`The hub is acting on a reading it could not verify. The emergency duty is held until the sensor recovers.`}
									</span>
								</span>
								<Button size="sm" variant="outline" onClick={retry}>
									{t`Retry`}
								</Button>
							</output>
						)}
						{/* Two columns above `md`, stacked below it. `lg` was one breakpoint
						    too late: at 768px each half still gets 671px, which is wider than
						    the plot needs, and the 768-1023 band is exactly the
						    tablet-landscape case where a stacked column costs a scroll for
						    no benefit.
						    The left half is the actuator: what duty is running, and how to
						    change it. The right half is the policy: the curve that would be
						    running it, drawn. They answer different questions and an operator
						    arrives with one of them, so they sit side by side instead of
						    stacking into a column that is twice as tall as it needs to be.
						    Below `md` the duty wins the first screen: it is the number most
						    visits come for, and the curve is context for it. */}
						<div className="grid gap-6 md:grid-cols-2 md:items-start">
							{/* ---------- Left: the actuator ---------- */}
							<div className="flex min-w-0 flex-col gap-4">
								<div className="min-w-0">
									<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
										{OUTCOME_TEXT.appliedDuty}
									</p>
									<div className="mt-1 flex flex-wrap items-baseline gap-x-3 gap-y-1">
										<span className="font-mono text-4xl font-semibold leading-none tabular-nums text-foreground">
											{fanLevelLabel(state)}
										</span>
										{/* The lead is duty AT a package temperature, and `Package`
										    here means the CPU package, not a software package. Keeping
										    the context is what stops the two colliding in the catalog. */}
										<span className="text-sm text-muted-foreground">
											{t({ message: "Package", context: "CPU package" })}{" "}
											{state.pkg_temp_read ? t`at ${fmtCelsius(state.pkg_temp_c)}` : t`temperature unknown`}
										</span>
									</div>
									<p className="mt-2 flex items-center gap-2 text-sm font-medium">
										<StatusGlyph tone={dynamicControl ? "success" : state.pfand_active ? "success" : "warning"} />
										{dynamicControl
											? t`Dynamic active`
											: state.pfand_active ? t`Curve running` : t`Curve stopped`}
									</p>
									{(!state.level_read || !state.pkg_temp_read) && (
										<div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
											<span>
												{!state.level_read
													? t`The current duty could not be read; the fan's present duty is unknown.`
													: t`The package temperature could not be read.`}
											</span>
											<Button size="sm" variant="ghost" onClick={retry}>
												{t`Retry`}
											</Button>
										</div>
									)}
								</div>

								<div className="flex flex-col gap-4 border-t border-border pt-4">
									{/* These are LEGACY ladder controls (POST /level, /mode). They are
									    only valid while the step-curve daemon owns the fan. In target
									    mode pfand-target is the sole writer; showing them would let a
									    click write /dev/pfanctl behind its back. */}
									{ladderWritable ? (
										<>
											<div className="flex flex-col gap-3">
												<ModeSwitch
													manual={manual}
													busy={written.busy}
													onAuto={() => manual && setArmed(modeIntent("auto"))}
													onManual={() => !manual && setArmed(modeIntent("manual"))}
												/>
												{!manual && (
													<p className="text-xs text-muted-foreground">
														{t`The curve daemon is in control. Switch to manual before setting a duty by hand.`}
													</p>
												)}
											</div>

											{manual && (
												<>
													<DutyLadder
														appliedName={OUTCOME_TEXT.appliedDuty}
														appliedLabel={fanLevelLabel(state)}
														appliedLevel={state.level_read ? state.level : null}
														target={targetDuty}
														disabled={written.busy}
														onChange={setTargetDuty}
													/>

													<div className="flex justify-end">
														<Button
															className="w-full sm:w-auto"
															disabled={written.busy}
															onClick={() => setArmed({ kind: "level", level: targetDuty })}
														>
															{t`Write this duty to the firmware`}
														</Button>
													</div>
												</>
											)}
										</>
									) : (
										<p className="text-xs text-muted-foreground">
											{t`The curve daemon owns the fan; stop it before setting a duty by hand.`}
										</p>
									)}
								</div>
								<RegressLine state={state} />
							</div>

							{/* ---------- Right: the policy ---------- */}
							<div className="flex min-w-0 flex-col gap-3">
								{curve ? (
									<>
										<CurvePlot
											curve={curve}
											tempC={state.pkg_temp_read ? state.pkg_temp_c : null}
											active={pro.state?.curve_active === true}
											proPoint={proPoint}
										/>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="min-w-0">
												{draft !== null ? (
													<p className="text-xs text-warning-text">{t`Unsaved changes`}</p>
												) : (
													<p className="text-xs text-muted-foreground">{t`The daemon picks the curve up on its next restart.`}</p>
												)}
											</div>
											{ladderWritable && <EditCurveSheet
												curve={curve}
												draft={draft}
												onChange={setDraft}
												onDiscard={() => setDraft(null)}
												busy={written.busy}
												outcome={outcome}
												offline={offline}
												unreadable={unreadable}
												refusal={refusal}
												retryWrite={retryWrite}
												onWrite={() => setArmed({ kind: "curve", curve })}
												onRetry={setArmed}
												onRestart={() => setArmed({ kind: "restart" })}
											/>}
										</div>
									</>
								) : (
									<div role="alert" className={cn("flex flex-col gap-3 rounded-md p-4", STATUS_TONE.warning)}>
										<p className="flex items-center gap-2 text-sm font-semibold">
											<StatusGlyph tone="warning" />
											{t`No curve on record.`}
										</p>
										<p className="text-sm opacity-90">
											{t`The daemon has no curve to follow. A duty can still be set by hand.`}
										</p>
										<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={retry}>
											{t`Retry`}
										</Button>
									</div>
								)}
							</div>
						</div>

						{/* Write feedback spans the full width: a banner about a write that
						    failed belongs to the whole panel, not to the half that started it. */}
						<div className="space-y-3">
							<WriteFeedback
								outcome={outcome}
								offline={offline}
								unreadable={unreadable}
								refusal={refusal}
								retryWrite={retryWrite}
								onRetry={setArmed}
								onRestart={() => setArmed({ kind: "restart" })}
							/>
						</div>
					</>
				)}
			</div>

			{armed && (
				<ArmedDialog
					write={armed}
					before={state?.curve ?? null}
					busy={written.busy}
					onFire={() => written.run(armed)}
					onCancel={() => setArmed(null)}
				/>
			)}
			</Card>
	)
}
