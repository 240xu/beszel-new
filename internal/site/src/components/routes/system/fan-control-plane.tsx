import { t } from "@lingui/core/macro"
import { AlertTriangleIcon, ChevronDownIcon, GaugeIcon, ThermometerIcon } from "lucide-react"
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog"
import { cn } from "@/lib/utils"
import {
	currentModeChoice,
	proCurve,
	proPlaneTitle,
	proTargetChoices,
	reported,
	useProFanState,
} from "@/lib/pro-fan-state"
import { readFault, type ReadFault } from "@/lib/fan-target-view"
import { setFanLevel } from "@/lib/plus-api"
import { curveAxis, curveDutyTicks, curveEnvelope, curvePath, curveX, dutyAt, FAN_DUTIES } from "@/lib/plus-fan-view"
import type { FanCurve, ProFanSetpoint, ProFanState } from "@/types"
import "./fan-control-plane.css"

// ---------------------------------------------------------------------------
// The 10/30 control plane — compact instrument strip.
//
// One slim state line answers what used to take a whole band: who owns the fan,
// the READ-BACK duty, the package temperature, and the active target or
// emergency edge. Below it, one two-column body: the left column holds a
// single-row four-way selector, the eleven real firmware duty steps and the one
// write path; the right column holds the small duty/temperature chart and the
// live sample strip. The twenty-two curve fields live behind one collapsed
// Details row, shared by both columns.
//
// The whole surface reads ONE unified ProFanState from useProFanState — one
// request, one poller — and never invents a second truth for mode, duty or
// temperature. The chart's ladder is curvePath(curve), its trim band is
// curveEnvelope(curve), and every marker is placed with curveX / curveAxis.
// ---------------------------------------------------------------------------

type ModeChoice = "curve" | ProFanSetpoint

/** One of the four choices on the one selector. Delegates to the shared
 *  projection so the panel and the rest of the app cannot disagree about the
 *  active controller. */
function choiceOf(state: ProFanState | null): ModeChoice {
	const choice = currentModeChoice(state)
	return choice.kind === "curve" ? "curve" : choice.targetC
}

/** Which daemon actually owns the fan, not which mode was requested. The hub
 *  can report `mode: target` while the ladder still owns the fan during a
 *  handover, or after the dynamic controller refuses to start; reading
 *  `ownership` is what keeps the strip from claiming a controller that is not
 *  driving anything. */
function statusOf(state: ProFanState | null): { text: string; tone: "success" | "neutral" | "warning" | "danger" } {
	if (state === null) return { text: t`Reading`, tone: "neutral" }
	if (state.health === "failsafe") return { text: t`Failsafe`, tone: "danger" }
	const ladder = state.ownership.ladder
	const target = state.ownership.target
	if (ladder === target) return { text: t`Switching`, tone: "warning" }
	if (target) {
		if (state.reachable === false) return { text: t`Target not held`, tone: "warning" }
		return { text: t`Dynamic active`, tone: "success" }
	}
	return state.curve_active ? { text: t`Curve active`, tone: "success" } : { text: t`Curve stopped`, tone: "neutral" }
}

function writeFaultText(fault: ReadFault): string {
	if (fault.kind === "offline") return t`The request never reached the server.`
	if (fault.kind === "unreadable") {
		return t`The server answered, but this panel could not read the result. The change may be in force; check the current state before writing again.`
	}
	return t`The write did not complete.`
}

/** Why the one write control is absent. Returning null is deliberate: a loading
 *  or target-mode panel must not claim the curve daemon owns the fan. */
function writeHint(state: ProFanState | null, busy: boolean): string | null {
	if (state === null) return null
	if (state.breaker_open) return t`Fan control is latched open after repeated failures; nothing was written.`
	if (state.health === "failsafe") {
		return t`The hub is acting on a reading it could not verify. The emergency duty is held until the sensor recovers.`
	}
	if (state.mode === "curve" && (state.curve_active || state.ownership.ladder)) {
		return t`The curve daemon owns the fan; stop it before setting a duty by hand.`
	}
	if (busy) return t`Controls are locked while the handover settles. Repeated clicks would start a second switch.`
	if (!state.level_read) return t`The current duty could not be read; the fan's present duty is unknown.`
	return null
}

/** The 22 fields the daemon writes, in file order. Shown verbatim in Details:
 *  a curve write sends all 22, so a diff that showed eight was hiding fourteen
 *  values the host would run. */
const CURVE_FIELDS: Array<keyof FanCurve> = [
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

function num(value: number | null | undefined): string {
	const v = reported(value)
	return v === null ? "—" : String(v)
}

// ---------------------------------------------------------------------------
// Right column: the small black line chart
// ---------------------------------------------------------------------------

function CurveFigure({ curve, state }: { curve: FanCurve; state: ProFanState }) {
	const active = state.curve_active
	const { minC, maxC } = curveAxis(curve)
	const span = maxC - minC || 1
	const tempC = reported(state.temp_c)
	const duty = reported(state.duty_pct)
	const point = active && tempC !== null && duty !== null
	const clipId = "fc-trim-" + useId().replace(/:/g, "")

	// The plot is drawn in a fixed 0..100 box and stretched by CSS, so every
	// horizontal position is a percentage shared by the SVG and the HTML marker.
	// Its real width is measured: the axis labels are thinned against the space
	// they actually have, which is why a wide card shows 26/30/77/82 and a 220px
	// column shows only the two real corners, 30/77.
	const plotRef = useRef<HTMLDivElement | null>(null)
	const [plotW, setPlotW] = useState(640)
	useEffect(() => {
		const el = plotRef.current
		if (!el || typeof ResizeObserver === "undefined") return
		const observer = new ResizeObserver((entries) => {
			const width = entries[0]?.contentRect.width ?? 0
			if (width > 0) setPlotW(width)
		})
		observer.observe(el)
		return () => observer.disconnect()
	}, [])

	const W = 100
	const H = 100
	const xOf = (temp: number) => ((temp - minC) / span) * W
	const yOf = (d: number) => H - d

	const ladder = curvePath(curve)
	const env = curveEnvelope(curve)
	const band = active && !env.flat ? env.area : ""

	// Only temperatures where the drawn path actually bends are labelled.
	// `WantFor` resolves a temperature at an edge to the band on its LEFT, so a
	// bend exists at e when the duty one degree above e differs from duty at e.
	const bends = [curve.idle, curve.t1, curve.t2, curve.t3, curve.t4, curve.t5]
		.filter((temp, i, arr) => arr.indexOf(temp) === i)
		.filter((temp) => temp > minC && temp < maxC)
		.filter((temp) => dutyAt(curve, temp) !== dutyAt(curve, temp + 1))
		.sort((a, b) => a - b)
	// A label is ~21px wide; 30px of air between two centred labels is the
	// packing limit, expressed in degrees through the measured plot width.
	const gapC = Math.max(1.5, (30 / Math.max(plotW, 300)) * span)
	// The band edges ARE the behaviour. Axis ends are only frame padding, so they
	// are placed last and dropped first when the plot is narrow.
	const priority = [curve.idle, curve.t5].filter(
		(temp, i, arr) => arr.indexOf(temp) === i && temp > minC && temp < maxC && bends.includes(temp)
	)
	const placed = new Set<number>(priority)
	for (const temp of bends) {
		if (!placed.has(temp) && [...placed].every((p) => Math.abs(temp - p) >= gapC)) placed.add(temp)
	}
	for (const temp of [minC, maxC]) {
		if ([...placed].every((p) => Math.abs(temp - p) >= gapC)) placed.add(temp)
	}
	const tempTicks = [...placed].sort((a, b) => a - b)

	// The duty ruler names ONLY real configured steps. curveDutyTicks without
	// includeTrim is exactly {L0..L5, E} deduplicated — no interpolated 50/75,
	// no uniform 0/25/50/75/100 ruler that would claim resolution WantFor lacks.
	const dutyTicks = curveDutyTicks(curve)

	const px = point ? curveX(curve, tempC!) : 0
	const py = point ? H - duty! : 0
	const emergPct = xOf(curve.emerg)
	// The wash starts at T5, where WantFor has already saturated to E; the dashed
	// EMERG rule is a DIFFERENT fact — where the latch releases. Painting the wash
	// from EMERG left a sliver of full-speed duty outside the red.
	const washFrom = xOf(curve.t5)
	// The trim band itself collapses to zero width in the emergency plateau, so
	// clipping at the release edge keeps the T5 riser visible without stacking a
	// translucent orange fill over the red wash.
	const clipW = Math.min(W, Math.max(0, xOf(Math.max(curve.t5, curve.emerg))))
	const baseLabel = point
		? t`Fan curve: ${curve.l0} percent at idle, ${curve.l5} percent up to ${curve.t5} degrees, ${curve.e} percent from ${curve.emerg} degrees. Now ${tempC} degrees, fan power ${duty} percent.`
		: t`Fan curve: ${curve.l0} percent at idle, ${curve.l5} percent up to ${curve.t5} degrees, ${curve.e} percent from ${curve.emerg} degrees.`
	// One accessible name: the read-back operating point AND the real duty steps.
	// No <title> — two names make a screen reader announce the figure twice.
	const ariaLabel = `${baseLabel} ${dutyTicks.join("/")}% ${t`Duty`}`

	return (
		<div className="fc-chart" data-testid="curve-figure">
			<div className="fc-axes">
				<div className="fc-y" data-fcp="y-ticks" aria-hidden="true">
					{dutyTicks.map((d) => (
						<span key={d} data-fcp="y-tick" style={{ bottom: `${d}%` }}>
							{d}
						</span>
					))}
				</div>

				<div className="fc-plot" ref={plotRef}>
					<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={ariaLabel}>
						{dutyTicks.map((d) => (
							<line
								key={d}
								x1="0"
								y1={yOf(d)}
								x2={W}
								y2={yOf(d)}
								className="fc-grid"
								vectorEffect="non-scaling-stroke"
							/>
						))}
						{tempTicks.slice(1, -1).map((temp) => (
							<line
								key={temp}
								x1={xOf(temp)}
								y1="0"
								x2={xOf(temp)}
								y2={H}
								className="fc-grid"
								vectorEffect="non-scaling-stroke"
							/>
						))}
						<rect
							x={washFrom}
							y="0"
							width={Math.max(0, W - washFrom)}
							height={H}
							className="fc-emerg"
							data-fcp="emerg-wash"
							data-testid="emerg-wash"
						/>
						{band && (
							<>
								<clipPath id={clipId}>
									<rect x="0" y="0" width={clipW} height={H} />
								</clipPath>
								<g clipPath={`url(#${clipId})`}>
									<path d={band} className="fc-band" vectorEffect="non-scaling-stroke" />
									<path d={env.upper} className="fc-band-edge" vectorEffect="non-scaling-stroke" />
									<path d={env.lower} className="fc-band-edge" vectorEffect="non-scaling-stroke" />
								</g>
								<path d={env.delivered} className="fc-delivered" vectorEffect="non-scaling-stroke" />
							</>
						)}
						<path d={ladder} className="fc-ladder" vectorEffect="non-scaling-stroke" />
						<line
							x1={emergPct}
							y1="0"
							x2={emergPct}
							y2={H}
							className="fc-emerg-line"
							data-fcp="emerg-line"
							vectorEffect="non-scaling-stroke"
						/>
						{point && (
							<>
								<line x1={px} y1="0" x2={px} y2={H} className="fc-guide" vectorEffect="non-scaling-stroke" />
								<line x1="0" y1={py} x2={W} y2={py} className="fc-guide" vectorEffect="non-scaling-stroke" />
							</>
						)}
					</svg>
					{point && (
						<>
							<span className="fc-dot" style={{ left: `${px}%`, top: `${py}%` }} aria-hidden="true" />
							<span
								className="fc-badge"
								aria-hidden="true"
								style={{
									left: `${Math.min(92, Math.max(8, px))}%`,
									top: `${Math.min(96, Math.max(4, py))}%`,
									transform: `translate(-50%, ${py < 22 ? "10px" : "calc(-100% - 10px)"})`,
								}}
							>
								{duty}%
							</span>
						</>
					)}
					<span className="fc-emerg-tag">
						{t`Emergency`} {curve.emerg}°
					</span>
				</div>

				<div className="fc-x" data-fcp="x-ticks" data-narrow={plotW <= 340 ? "true" : "false"} aria-hidden="true">
					{tempTicks.map((temp) => {
						const left = xOf(temp)
						// Labels are centred on their tick except at the frame, where a
						// centred label would hang outside the card.
						const align = left <= 1 ? "start" : left >= 99 ? "end" : "center"
						return (
							<span
								key={temp}
								className={cn("fc-x-tick", `fc-x-tick--${align}`)}
								data-fcp="x-tick"
								data-x={`${left}%`}
								style={{ left: `${left}%` }}
							>
								{temp}°
							</span>
						)
					})}
				</div>
			</div>

			<div className="fc-legend">
				<span>
					<i className="fc-key fc-key--ladder" aria-hidden="true" />
					{t`Configured ladder`}
				</span>
				{active && !env.flat && (
					<span>
						<i className="fc-key fc-key--band" aria-hidden="true" />
						{t`Continuous range`}
					</span>
				)}
				{active && !env.flat && (
					<span>
						<i className="fc-key fc-key--del" aria-hidden="true" />
						{t`Delivered law`}
					</span>
				)}
				{point && (
					<span>
						<i className="fc-key fc-key--now" aria-hidden="true" />
						{t`Now`} ({tempC}°C, {duty}%)
					</span>
				)}
			</div>
		</div>
	)
}

// ---------------------------------------------------------------------------
// One row: the two controllers and the three published setpoints
// ---------------------------------------------------------------------------

function ModeSelector({
	state,
	busy,
	onChoose,
}: {
	state: ProFanState | null
	busy: boolean
	onChoose: (choice: ModeChoice) => void
}) {
	const current = choiceOf(state)
	const targets = proTargetChoices(state)
	const options: Array<{ value: ModeChoice; label: string }> = [
		{ value: "curve", label: t`Curve` },
		...targets.map((c) => ({ value: c as ProFanSetpoint, label: `${c}°C` })),
	]
	const inTransition = state !== null && state.ownership.ladder === state.ownership.target
	const disabled = (value: ModeChoice) => busy || (inTransition && current !== value) || state === null
	const move = (e: ReactKeyboardEvent<HTMLDivElement>) => {
		if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(e.key)) return
		e.preventDefault()
		const enabled = options.filter((o) => !disabled(o.value))
		const i = enabled.findIndex((o) => o.value === current)
		const next =
			enabled[(i + (e.key === "ArrowLeft" || e.key === "ArrowUp" ? -1 : 1) + enabled.length) % enabled.length]
		if (next) {
			onChoose(next.value)
			const btn = e.currentTarget.querySelector<HTMLButtonElement>(`[data-choice="${next.value}"]`)
			btn?.focus()
		}
	}
	const cfg = proCurve(state)
	const dutySteps = cfg ? curveDutyTicks(cfg).join("/") : "25/40/100"
	const groupLabel = `${t`Controller`} · ${dutySteps}% duty steps`

	return (
		<div className="fcp-mode" data-fcp="segments">
			<div
				className="fc-seg-grid"
				role="radiogroup"
				aria-label={groupLabel}
				aria-busy={busy || inTransition}
				data-fcp="radiogroup"
				data-current={current === "curve" ? "curve" : "target"}
				data-tap="48"
				onKeyDown={move}
			>
				<button
					type="button"
					role="radio"
					className="fc-seg-main"
					data-choice="curve"
					data-fcp="segment-curve"
					data-segment="curve"
					data-tap="48"
					aria-checked={current === "curve"}
					tabIndex={current === "curve" ? 0 : -1}
					disabled={disabled("curve")}
					onClick={() => onChoose("curve")}
				>{t`Curve`}</button>
				{targets.map((c) => (
					<button
						key={c}
						type="button"
						role="radio"
						className="fc-temp"
						data-choice={String(c)}
						data-fcp={`temp-${c}`}
						data-temp={c}
						data-tap="48"
						aria-checked={current === c}
						tabIndex={current === c ? 0 : -1}
						disabled={disabled(c as ProFanSetpoint)}
						onClick={() => onChoose(c as ProFanSetpoint)}
					>
						{c}°C
					</button>
				))}
			</div>
		</div>
	)
}

// ---------------------------------------------------------------------------
// The eleven orange duty rungs — read only, never a second write path
// ---------------------------------------------------------------------------

function DutyLadder({ state }: { state: ProFanState }) {
	const actual = reported(state.duty_pct)
	const predicted = reported(state.skeleton_pct)
	const delivered = reported(state.delivered_pct)
	const gap = actual !== null && predicted !== null ? Math.round((actual - predicted) * 10) / 10 : null
	const gapText = gap === null ? "—" : `${gap > 0 ? "+" : ""}${gap}`
	// The rung scale is the eleven real firmware duties. The two markers carry
	// their raw percentage as the inline offset: the black line is the read-back,
	// the diamond is the configured step prediction, and the distance between
	// them IS the +14 deviation the caption names.
	const actualPos = actual === null ? null : `${actual}%`
	const predictedPos = predicted === null ? null : `${predicted}%`
	const activeIndex = actual === null ? -1 : FAN_DUTIES.reduce((best, d, i) => (d <= actual ? i : best), -1)

	const ariaLabel = `${t`Fan power`} ${num(actual)}% · ${t`Configured step`} ${num(predicted)}% · ${gapText}`

	return (
		<div className="fc-ladder-block">
			<div className="fc-ladder-head">
				<span className="fcp-note">
					<i className="fc-key fc-key--actual" aria-hidden="true" />
					{t`Fan power`} {num(actual)}%{" / "}
					<i className="fc-key fc-key--predict" aria-hidden="true" />
					{t`Configured step`} {num(predicted)}%
				</span>
				<span className="fcp-note fc-ladder-gap" data-testid="duty-gap">
					{gapText}
				</span>
			</div>
			<div
				className="fc-rungs rungs fcp-rungs"
				data-fcp="rungs"
				data-testid="duty-ladder"
				data-duty-actual={num(actual)}
				data-duty-predict={num(predicted)}
				role="img"
				aria-hidden="true"
				aria-label={ariaLabel}
			>
				{FAN_DUTIES.map((d, i) => (
					<i
						key={d}
						data-fcp="rung"
						data-duty={d}
						data-fill={actual !== null && d <= actual ? "true" : undefined}
						data-active={i === activeIndex ? "true" : undefined}
						aria-hidden="true"
					/>
				))}
				<span
					className="fc-actual actual"
					data-fcp="rung-actual"
					data-marker="actual"
					data-duty-actual={num(actual)}
					data-pos={actualPos ?? ""}
					style={actualPos ? { left: actualPos, insetInlineStart: actualPos } : undefined}
					aria-hidden="true"
				/>
				<span
					className="fc-diamond diamond fc-predict"
					data-fcp="rung-predict"
					data-marker="predicted"
					data-duty-predict={num(predicted)}
					data-pos={predictedPos ?? ""}
					style={predictedPos ? { left: predictedPos, insetInlineStart: predictedPos } : undefined}
					aria-hidden="true"
				/>
			</div>
			<div className="fc-rung-scale" aria-hidden="true">
				{FAN_DUTIES.map((d, i) => (
					<span key={d} data-testid="duty-tick" data-fcp="duty-tick">
						{i === FAN_DUTIES.length - 1 ? `${d}%` : d}
					</span>
				))}
			</div>
			{/* The two model predictions are part of the ladder's accessible name,
			    not a second visible line: as bare "30 · 25" under the scale they
			    read as a stray value with no label. */}
			<span className="fc-sr-only" data-testid="duty-skeleton">
				{num(predicted)}
			</span>
			<span className="fc-sr-only" data-testid="duty-delivered">
				{num(delivered)}
			</span>
		</div>
	)
}

// ---------------------------------------------------------------------------
// The live sample strip — target mode only
// ---------------------------------------------------------------------------

function LiveStrip({ state, nowMs }: { state: ProFanState; nowMs: number }) {
	const live = state.live
	const empty = !live || Object.keys(live).length === 0
	const floor = reported(live?.floor_c) ?? reported(state.floor_c)
	const fields: Array<[string, string, string]> = [
		["cpu_pct", t`Load`, `${num(live?.cpu_pct)}%`],
		["temp_ema_c", t`EMA temp`, `${num(live?.temp_ema_c)}°C`],
		["feedforward_pct", t`Feedforward`, `${num(live?.feedforward_pct)}%`],
		["trim_pct", t`Trim`, `${num(live?.trim_pct)}%`],
		["floor_c", t`Floor`, `${num(floor)}°C`],
	]
	const ageS = live?.at === undefined ? null : Math.max(0, Math.round((nowMs - live.at * 1000) / 1000))
	return (
		<div
			className="fc-live live"
			data-fcp="live"
			data-testid="live-strip"
			data-live-keys="load,ema,feedforward,trim,floor"
			data-stale={state.live_fresh === false ? "true" : "false"}
			data-empty={empty ? "true" : "false"}
			aria-live="off"
		>
			<span className="fc-live-head">
				{empty
					? t`Waiting for the first live sample`
					: state.live_fresh === false
						? t`Live readings are stale`
						: t`Live readings`}
				{!empty && (
					<>
						{" · "}
						<span data-testid="live-age">{ageS === null ? "—" : `${ageS}s`}</span>
					</>
				)}
			</span>
			{!empty &&
				fields.map(([key, label, value]) => (
					<span key={key} data-field={key}>
						{label} <b>{value}</b>
					</span>
				))}
		</div>
	)
}

// ---------------------------------------------------------------------------
// The plane
// ---------------------------------------------------------------------------

export function FanControlPlane(_props: { grid: boolean; dataEmpty: boolean }) {
	const pro = useProFanState()
	const state = pro.state
	const status = statusOf(state)
	const curve = proCurve(state)
	const [confirm, setConfirm] = useState<ModeChoice | null>(null)
	const [expanded, setExpanded] = useState(false)
	const [manualDuty, setManualDuty] = useState(40)
	const [writing, setWriting] = useState(false)
	const [writeFault, setWriteFault] = useState<ReadFault | null>(null)

	const choose = useCallback(
		(choice: ModeChoice) => {
			if (choice === choiceOf(pro.state)) return
			setConfirm(choice)
		},
		[pro.state]
	)

	const commit = useCallback(async () => {
		if (confirm === null) return
		const c = confirm
		setConfirm(null)
		if (c === "curve") await pro.commitMode("curve")
		else await pro.commitMode("target", c as ProFanSetpoint)
	}, [confirm, pro])

	const confirmLabel = confirm === null ? "" : String(confirm)
	// A stale manual duty must not linger in a closed dialog after a mode change.
	useEffect(() => {
		if (state?.mode === "target") setExpanded(false)
	}, [state?.mode])

	const duty = reported(state?.duty_pct)
	const temp = reported(state?.temp_c)
	const canWrite =
		state !== null &&
		state.mode === "curve" &&
		!state.curve_active &&
		!state.ownership.ladder &&
		!pro.busy &&
		!state.breaker_open &&
		state.health !== "failsafe" &&
		state.level_read
	const hint = canWrite ? null : writeHint(state, pro.busy)
	const dutyIndex = Math.max(0, FAN_DUTIES.findIndex((d) => d === manualDuty))
	// ONE write path. The single CTA calls this; clicking a rung never does. The
	// daemon gate is checked here, not in the UI.
	const writeManual = useCallback(async () => {
		if (!canWrite || writing) return
		setWriteFault(null)
		setWriting(true)
		try {
			await setFanLevel(manualDuty, true)
		} catch (err: unknown) {
			setWriteFault(readFault(err))
		} finally {
			setWriting(false)
			pro.retry()
		}
	}, [canWrite, manualDuty, pro, writing])

	return (
		<Card
			className="fcp fct col-span-full min-w-0 p-3 sm:p-4"
			data-testid="fan-control-plane"
			data-fcp="motion"
			data-reduced-motion="respect"
		>
			{/* One compact instrument card, sized to the Extended metrics card beside it.
			    The card keeps only what is read at a glance: the read-back duty, the
			    temperature it answers, who owns the fan, the curve's shape, and the one
			    four-way selector. The eleven firmware steps, the one manual write path,
			    the live sample and the twenty-two curve fields move into Details — they
			    are reference, not glanceable state, and they were what made this card
			    three rows tall. */}
			<header className="fcp-head" data-fcp="head">
				<div className="fcp-head-id">
					<span className={cn("fc-dot-status", `fc-tone--${status.tone}`)} aria-hidden="true" />
					<h3 className="fcp-title">{proPlaneTitle()}</h3>
					<span
						className="fcp-chip"
						data-fcp="status"
						data-testid="plane-status"
						role="status"
						aria-live="polite"
					>
						{status.text}
					</span>
				</div>
				<button
					type="button"
					className="fcp-details-btn"
					data-testid="open-details"
					data-tap="48"
					onClick={() => setExpanded(true)}
				>
					{t`Details`}
				</button>
			</header>

			<section className="fcp-state" data-fcp="state" data-testid="state-band">
				<dl className="fcp-state-stats">
					<div className="fcp-state-hero">
						<dt>
							<GaugeIcon className="size-3.5" aria-hidden="true" />
							<span className="truncate">{t`Fan power`}</span>
						</dt>
						<dd data-fcp="duty" data-testid="duty-actual">
							{state?.level_read ? (duty === null ? "—" : `${duty}%`) : "—"}
						</dd>
					</div>
					<div className="fcp-state-temp">
						<dt>
							<ThermometerIcon className="size-3.5" aria-hidden="true" />
							<span className="truncate">{t`Package temp`}</span>
						</dt>
						<dd data-fcp="temp-actual" data-testid="temp-actual">
							{state?.pkg_temp_read ? (temp === null ? "—" : `${temp} °C`) : "—"}
						</dd>
					</div>
					<div className="fcp-state-target">
						<dt>{state?.mode === "target" ? t`Target` : t`Emergency`}</dt>
						<dd data-testid="target-c">
							{state?.mode === "target" ? `${state.target_c}°C` : curve ? `${curve.emerg}°C` : "—"}
						</dd>
					</div>
				</dl>
			</section>

			<div className="fc-plotbox" data-fcp="observe" data-region="observe">
				{curve && state ? (
					<CurveFigure curve={curve} state={state} />
				) : (
					<p className="fcp-note">{state ? t`No curve is on record.` : t`Reading the fan state…`}</p>
				)}

				{state?.mode === "target" && state.reachable === false && (
					<p className="fc-unreachable" data-testid="target-unreachable" role="status">
						<AlertTriangleIcon className="size-3.5" aria-hidden="true" />
						{t`${state.target_c}°C cannot be reached — even at full speed`}
						{state.floor_c != null && `, ${t`Floor`} ${state.floor_c}°C`}
					</p>
				)}
			</div>

			<div className="fcp-mode" data-fcp="control" data-region="control">
				<ModeSelector state={state} busy={pro.busy} onChoose={choose} />
			</div>
			{hint && <p className="fcp-hint">{hint}</p>}

			{/* Everything that is reference rather than glanceable lives here. The card
			    above never grows: this dialog is where the ladder, the write path, the
			    live strip and the curve fields stay reachable without owning the layout. */}
			<Dialog open={expanded} onOpenChange={setExpanded}>
				<DialogContent forceMount className="max-h-[85vh] max-w-2xl overflow-y-auto" data-fcp="details" data-testid="details">
					<DialogHeader>
						<DialogTitle>{t`Fan details`}</DialogTitle>
						<DialogDescription>
							{t`The eleven firmware steps, the single write path, the live sample and the twenty-two curve fields.`}
						</DialogDescription>
					</DialogHeader>

					<div className="fc-details-body">
						<DutyLadder state={state ?? ({} as ProFanState)} />

						{canWrite && (
							<div className="fc-write-block" data-testid="manual-write-block">
								<div className="fc-write-head">
									<label className="fcp-note" htmlFor="fcp-manual-duty">{t`Manual duty`}</label>
									<span className="fc-write-value" aria-hidden="true">{manualDuty}%</span>
								</div>
								<div className="fc-write-row">
									<input
										id="fcp-manual-duty"
										className="fc-range"
										type="range"
										min={0}
										max={FAN_DUTIES.length - 1}
										step={1}
										value={dutyIndex}
										onChange={(e) => {
											const next = FAN_DUTIES[Number(e.target.value)] ?? FAN_DUTIES[0]
											setManualDuty(next)
											setWriteFault(null)
										}}
										aria-label={t`Target duty`}
										aria-valuetext={`${manualDuty}%`}
										data-tap="48"
									/>
									<button
										type="button"
										className="fc-write"
										data-fcp="write"
										data-testid="manual-write"
										data-tap="48"
										disabled={writing}
										aria-busy={writing}
										onClick={() => {
											void writeManual()
										}}
									>
										{t`Write this duty to the firmware`} ({manualDuty}%)
									</button>
								</div>
								{writeFault && (
									<p className="fcp-fault" role="alert">
										{writeFaultText(writeFault)}
									</p>
								)}
							</div>
						)}

						{state && <LiveStrip state={state} nowMs={pro.nowMs} />}

						{curve && (
							<dl className="fc-fields">
								{CURVE_FIELDS.map((key) => (
									<div key={String(key)} data-testid="curve-field" data-field={String(key)}>
										<dt>{String(key)}</dt>
										<dd>{num(curve[key])}</dd>
									</div>
								))}
							</dl>
						)}

						{(pro.fault || pro.writeFault) && (
							<p className="fcp-fault" role="alert">
								{(pro.writeFault ?? pro.fault)?.detail ?? (pro.writeFault ?? pro.fault)?.kind}
							</p>
						)}
					</div>

					<DialogFooter>
						<Button size="default" variant="ghost" data-testid="retry" data-tap="48" onClick={pro.retry}>
							{t`Retry`}
						</Button>
						<Button size="default" variant="outline" data-testid="close-details" onClick={() => setExpanded(false)}>
							{t`Close`}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>

			{/* one confirm dialog for the one selector */}
			<Dialog open={confirm !== null} onOpenChange={(open) => !open && setConfirm(null)}>
				<DialogContent className="max-w-sm">
					<DialogHeader>
						<DialogTitle>
							{confirm === "curve" ? t`Return to the curve` : t`Change the expected temperature`}
						</DialogTitle>
						<DialogDescription>
							{confirm === "curve"
								? t`The dynamic controller will be stopped and the ladder curve with its daily profile timer will resume. Only one controller may own the fan.`
								: t`The ladder daemon and its daily profile timer will be stopped, and the dynamic controller will take over the fan at ${confirmLabel}°C.`}
						</DialogDescription>
					</DialogHeader>
					{confirm === 35 && (
						<p className="fcp-note">
							{t`At full speed the fan may still not hold 35°C. The panel will report the floor and the shortfall instead of claiming the target is held.`}
						</p>
					)}
					<DialogFooter>
						<Button
							size="default"
							variant="outline"
							data-testid="confirm-dialog-cancel"
							onClick={() => setConfirm(null)}
						>{t`Cancel`}</Button>
						<Button
							size="default"
							data-testid="confirm-dialog-commit"
							onClick={() => {
								void commit()
							}}
							disabled={pro.busy}
						>{t`Confirm`}</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</Card>
	)
}

export default FanControlPlane
