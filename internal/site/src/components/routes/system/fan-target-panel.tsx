import { t } from "@lingui/core/macro"
import {
	ActivityIcon,
	AlertOctagonIcon,
	AlertTriangleIcon,
	CheckCircle2Icon,
	GaugeIcon,
	InfoIcon,
	LoaderCircleIcon,
	ThermometerIcon,
} from "lucide-react"
import { useCallback, useEffect, useState, type ReactNode } from "react"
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
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { UNKNOWN } from "@/lib/plus-metrics"
import { hourWithSeconds, cn } from "@/lib/utils"
import type { FanTargetMode, ProFanSetpoint, ProFanState } from "@/types"
import {
	LIVE_FRESH_MS,
	SWITCH_SETTLE_MS,
	fmtPct,
	fmtSignedPct,
	fmtTemp,
	isVersionSkew,
	liveView,
	reachability,
	switchView,
	targetChoices,
	type ReadFault,
	type SwitchView,
} from "@/lib/fan-target-view"
import {
	PRO_FAN_POLL_MS,
	currentModeChoice,
	toFanTargetState,
	type ReadStatus,
} from "@/lib/pro-fan-state"

// ---------------------------------------------------------------------------
// FanTargetPanel — CONTROLLED dynamic-tuning view.
//
// This component owns NO poller and NO data fetching. The parent owns one
// `ProFanState` via `useProFanState()` and passes it down; every number on this
// card and every number on the curve card come from that same object. A mode or
// setpoint change is handed to `onSwitch`, which funnels into the single
// `setProFanMode` write path. The old card polled /api/plus/fan/target on its
// own 10s timer, so two panels could show two temperatures, two modes and two
// daemon-ownership answers for one machine.
//
// What is preserved: the three selectable setpoints, the transition lock (no
// second pfan-mode call mid-handover), the daemon ownership strip, the live
// four-state block, the 35C unreachable panel with floor + shortfall, and the
// four-way error triage. Only data acquisition was removed.
// ---------------------------------------------------------------------------

export interface FanTargetPanelProps {
	/** The single authoritative state. Null until the first read answers. */
	state: ProFanState | null
	/** Read status of that single poller. */
	status: ReadStatus
	/** Classified failure of the last read, if any. */
	fault?: ReadFault | null
	/** Classified failure of the last mode write, if any. */
	writeFault?: ReadFault | null
	/** Epoch ms of the last successful read, from the same poller. */
	lastUpdated?: number | null
	/** Ticking clock owned by the parent hook (no second timer here). */
	nowMs: number
	/** True while a mode write is in flight. */
	busy?: boolean
	/** Re-read the unified state now. */
	onRetry: () => void
	/** Switch curve <-> target(35/45/50) through the single write path. */
	onSwitch: (mode: FanTargetMode, targetC?: ProFanSetpoint) => void
	/** Dismiss a standing write fault. */
	onDismissWriteFault?: () => void

	/** Host name shown beside the title. Purely cosmetic; omit for none. */
	host?: string
	/** Override the heading. Defaults to the catalog's "Dynamic tuning". */
	title?: string
	/** Override the one-line explainer. */
	description?: string
	/** Render as a section inside the parent's single Card instead of a second
	 *  Card. The Pro control plane is ONE panel; this block is its controller
	 *  selector, not a sibling surface. */
	embedded?: boolean
	/** Forwarded to the root element. */
	className?: string
}

interface Pending {
	mode: FanTargetMode
	targetC: number
	kind: "mode" | "setpoint"
}

const SEVERITY_TONE = {
	success: "border-success/40 bg-success-muted/60 text-success-text",
	warning: "border-warning/40 bg-warning-muted/60 text-warning-text",
	danger: "border-destructive/40 bg-destructive/10 text-destructive-text",
	info: "border-info/40 bg-info-muted/60 text-info-text",
	muted: "border-border bg-muted/30 text-muted-foreground",
} as const

type Severity = keyof typeof SEVERITY_TONE

const SEVERITY_ICON = {
	success: CheckCircle2Icon,
	warning: AlertTriangleIcon,
	danger: AlertOctagonIcon,
	info: InfoIcon,
	muted: InfoIcon,
} as const

/** A bordered status surface. Full hairline border + an icon, so the severity
 *  survives a greyscale screenshot and does not ride on colour alone. */
function StatusSurface({
	severity,
	title,
	children,
	action,
	live = "polite",
}: {
	severity: Severity
	title: ReactNode
	children?: ReactNode
	action?: ReactNode
	live?: "polite" | "off"
}) {
	const Icon = SEVERITY_ICON[severity]
	return (
		<div
			role={live === "off" ? undefined : "status"}
			aria-live={live === "off" ? undefined : live}
			className={cn("flex flex-col gap-3 rounded-md border p-3 sm:flex-row sm:items-center sm:justify-between", SEVERITY_TONE[severity])}
		>
			<div className="min-w-0 space-y-1">
				<p className="flex items-center gap-2 text-sm font-semibold">
					<Icon className="size-4 shrink-0" aria-hidden="true" />
					{title}
				</p>
				{children && <div className="text-sm opacity-90">{children}</div>}
			</div>
			{action && <div className="shrink-0">{action}</div>}
		</div>
	)
}

/** Fault copy lives here, not in the poller. A raw `err.message` is shown only
 *  as a small monospace detail line; the headline always names the class of
 *  failure in words the operator can act on. */
function faultTitle(fault: ReadFault, write: boolean): string {
	if (fault.kind === "offline") {
		return write ? t`The mode change never reached the hub.` : t`The hub did not answer.`
	}
	if (fault.kind === "unreadable") {
		return write
			? t`The hub answered, but the result could not be read. The mode may already have changed; check the state before switching again.`
			: t`The hub answered in a shape this panel cannot read.`
	}
	if (fault.kind === "refused") {
		if (isVersionSkew(fault)) {
			return t`This panel and the hub disagree about the request format. Update the hub or reload the page.`
		}
		return write ? t`The hub refused the mode change.` : t`The hub refused to report the fan target state.`
	}
	return write ? t`The mode change did not complete.` : t`The fan target state could not be read.`
}

function FaultBanner({
	fault,
	write,
	onRetry,
	onDismiss,
}: {
	fault: ReadFault
	write: boolean
	onRetry: () => void
	onDismiss?: () => void
}) {
	return (
		<StatusSurface
			severity={fault.kind === "unreadable" ? "warning" : "danger"}
			title={faultTitle(fault, write)}
			action={
				<div className="flex flex-wrap gap-2">
					<Button className="w-full sm:w-auto" size="sm" variant="outline" onClick={onRetry}>
						{t`Retry`}
					</Button>
					{onDismiss && (
						<Button className="w-full sm:w-auto" size="sm" variant="ghost" onClick={onDismiss}>
							{t`Dismiss`}
						</Button>
					)}
				</div>
			}
			live="off"
		>
			<div className="space-y-1 text-xs">
				{fault.status !== undefined && (
					<p>
						{t`HTTP status`}{" "}
						<span className="font-mono tabular-nums">{fault.status}</span>
					</p>
				)}
				{fault.code !== undefined && (
					<p>
						{t`Reason code`}{" "}
						<span className="font-mono">{fault.code}</span>
					</p>
				)}
				{fault.detail && <p className="break-all font-mono opacity-70">{fault.detail}</p>}
			</div>
		</StatusSurface>
	)
}

function ReadState({ first }: { first: boolean }) {
	return (
		<StatusSurface severity="muted" title={first ? t`Reading the fan target state…` : t`Refreshing the fan target state…`}>
			<span className="inline-flex items-center gap-2 text-xs">
				<LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />
				{first ? t`No state is on record yet.` : t`Showing the last reading until this poll answers.`}
			</span>
		</StatusSurface>
	)
}

/** One option of the single mode/setpoint segmented control. Unlike the old
 *  two-group layout there is no separate "controller" switch: this button is
 *  the whole decision, so the active one is the only highlighted element. */
function ModeChoiceButton({
	active,
	pending,
	disabled,
	onClick,
	children,
}: {
	active: boolean
	pending: boolean
	disabled: boolean
	onClick: () => void
	children: ReactNode
}) {
	return (
		<Button
			type="button"
			size="sm"
			variant={active ? "default" : "ghost"}
			aria-pressed={active}
			aria-busy={pending}
			disabled={disabled}
			onClick={onClick}
			className={cn(
				"min-w-16 grow justify-center rounded-sm px-3",
				active && "shadow-sm",
				!active && "text-muted-foreground hover:text-foreground"
			)}
		>
			{pending && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
			{children}
		</Button>
	)
}

function Readout({
	label,
	value,
	note,
	icon,
}: {
	label: ReactNode
	value: string
	note?: ReactNode
	icon?: ReactNode
}) {
	return (
		<div className="min-w-0 rounded-md border border-border bg-background/40 p-2.5">
			<dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
				{icon}
				{label}
			</dt>
			<dd className="mt-1 font-mono text-sm font-semibold tabular-nums text-foreground">{value}</dd>
			{note && <dd className="mt-0.5 text-xs text-muted-foreground">{note}</dd>}
		</div>
	)
}

const iconClass = "size-3.5 shrink-0"

/** The whole live block. Projected from the ONE state via `toFanTargetState`,
 *  so it renders the same duty/temperature the curve card renders. */
function LiveBlock({
	state,
	nowMs,
	liveFresh,
}: {
	state: ReturnType<typeof toFanTargetState>
	nowMs: number
	/** The hub's own freshness gate; `live` is gated on it, not on our clock. */
	liveFresh: boolean
}) {
	const view = liveView(state, nowMs)
	const reach = reachability(state)

	if (view.status === "no_controller") {
		return (
			<StatusSurface severity="muted" title={t`No live readings — the dynamic controller is not running`}>
				<p className="text-xs">
					{t`Switch to Dynamic to start the controller. Readings appear here once it publishes its first sample.`}
				</p>
			</StatusSurface>
		)
	}

	// The hub's `live_fresh` gate only decides whether a NEW sample exists; it
	// must NOT discard the LAST sample. `liveView` already classifies an old
	// sample as "stale", and the stale branch below keeps those numbers on
	// screen with a qualifier. Returning "waiting for first sample" here made
	// the stale branch unreachable and threw away the only real reading the
	// operator had. Only a genuinely absent sample waits.
	if (view.status === "silent" || !state?.live) {
		return (
			<StatusSurface severity="warning" title={t`Waiting for the first live sample`}>
				<p className="text-xs">
					{t`The controller is running but has not published a sample yet. This is normal for a few seconds after a switch.`}
				</p>
			</StatusSurface>
		)
	}

	const live = state.live
	return (
		<div className="space-y-3">
			{/* A stale sample (live_fresh === false) is still a real reading:
			    keep every number on screen and qualify it. This branch is now
			    reachable because the early return above no longer keys on
			    `liveFresh`. */}
			{(view.status === "stale" || !liveFresh) && (
				<StatusSurface severity="warning" title={t`Live readings are stale`} live="off">
					<p className="text-xs">
						{t`The controller has not published a sample in ${view.ageS ?? 0} seconds. The numbers below are the last reading and may not describe the fan right now.`}
					</p>
				</StatusSurface>
			)}
			{/* Three numbers matter at a glance: how hot it is, what we asked
			    for, and what the fan is actually doing. Everything else is
			    diagnostic detail and lives behind the disclosure below — same
			    data, far less visual noise. */}
			<dl className="grid grid-cols-3 gap-2">
				<Readout
					label={t`Package temp`}
					value={fmtTemp(live.temp_c)}
					icon={<ThermometerIcon className={iconClass} aria-hidden="true" />}
				/>
				<Readout label={t`Target`} value={fmtTemp(live.target_c ?? state.target_c)} />
				<Readout
					label={t`Fan power`}
					value={fmtPct(live.duty_pct)}
					note={reach?.atFullSpeed ? t`At full speed` : undefined}
				/>
			</dl>

			<details className="group rounded-md border border-border bg-background/40 px-3 py-2">
				<summary className="cursor-pointer list-none text-xs font-medium text-muted-foreground marker:hidden">
					{t`Live readings`}
				</summary>
				<dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
					<Readout
						label={t`EMA temp`}
						value={fmtTemp(live.temp_ema_c)}
						icon={<ActivityIcon className={iconClass} aria-hidden="true" />}
						note={t`Smoothed`}
					/>
					<Readout
						label={t`Load`}
						value={fmtPct(live.cpu_pct)}
						icon={<GaugeIcon className={iconClass} aria-hidden="true" />}
					/>
					<Readout label={t`Feedforward`} value={fmtPct(live.feedforward_pct)} />
					<Readout label={t`Trim`} value={fmtSignedPct(live.trim_pct)} />
					<Readout
						label={t`Reachable`}
						value={live.reachable === undefined ? UNKNOWN : live.reachable ? t`Yes` : t`No`}
						note={reach && reach.floorC !== null ? t`Floor ${fmtTemp(reach.floorC)}` : undefined}
					/>
				</dl>
				{/* 35 °C / unreachable: one restrained line + the numbers, not a
				    full danger panel competing with the three primary readings. */}
				{reach && reach.unreachable && (
					<div className="mt-2 space-y-1 border-t border-border pt-2 text-xs text-warning-text">
						<p className="font-semibold">
							{t`${reach.targetC}°C cannot be reached — even at full speed`}
						</p>
						<p>
							{t`The physical floor at the current load is ${fmtTemp(reach.floorC)}. Full speed still leaves a shortfall of ${reach.gapC === null ? UNKNOWN : `${reach.gapC} °C`}; the target is reported as NOT held.`}
						</p>
						{reach.emergency && (
							<p className="font-semibold">
								{t`Package temperature is at the emergency edge. Full-speed failsafe is driving the fan.`}
							</p>
						)}
						{!reach.atFullSpeed && !reach.emergency && (
							<p>{t`The controller is saturating its duty command toward full speed.`}</p>
						)}
						<p className="opacity-80">
							{t`Pick 45°C or 50°C, or reduce the load. This panel will not show the target as held.`}
						</p>
					</div>
				)}
			</details>
		</div>
	)
}

/** Daemon ownership strip: the mutually-exclusive pair made visible. Reads the
 *  unified state's `ownership`, not a second endpoint. */
function OwnershipStrip({ view, state }: { view: SwitchView; state: ProFanState | null }) {
	const items: Array<{ label: string; active: boolean; hint: string }> = [
		{
			label: t`Ladder daemon`,
			active: state?.ownership.ladder === true,
			hint: state?.ownership.ladder === true ? t`Active` : t`Stopped`,
		},
		{
			label: t`Dynamic daemon`,
			active: state?.ownership.target === true,
			hint: state?.ownership.target === true ? t`Active` : t`Stopped`,
		},
		{
			label: t`Daily profile timer`,
			active: state?.ownership.timer === true,
			hint: state?.ownership.timer === true ? t`Active` : t`Stopped`,
		},
	]
	return (
		<div className="flex flex-wrap items-center gap-2 text-xs">
			{items.map((item) => (
				<Badge key={item.label} variant={item.active ? "success" : "neutral"} dot>
					{item.label}: {item.hint}
				</Badge>
			))}
			{view.ownership === "transition" && (
				<Badge variant="warning" dot>
					<Tooltip>
						<TooltipTrigger asChild>
							<span>{t`Switching`}</span>
						</TooltipTrigger>
						<TooltipContent className="max-w-72">
							{view.reasons.includes("both_active")
								? t`Both daemons report active. pfan-mode has not finished the handover.`
								: view.reasons.includes("none_active")
									? t`Neither daemon reports active. The handover is still in progress.`
									: t`One daemon is stopping and the other is starting. Controls are locked until the handover settles.`}
						</TooltipContent>
					</Tooltip>
				</Badge>
			)}
		</div>
	)
}

export function FanTargetPanel({
	state,
	status,
	fault = null,
	writeFault = null,
	lastUpdated = null,
	nowMs,
	busy = false,
	onRetry,
	onSwitch,
	onDismissWriteFault,
	host,
	title,
	description,
	className,
	embedded = false,
}: FanTargetPanelProps) {
	// The ONLY projection of the unified state into the shape the tested
	// live/reachability/switch decisions expect. No fetch, no second truth.
	const targetState = toFanTargetState(state)

	const [pending, setPending] = useState<Pending | null>(null)
	const [phase, setPhase] = useState<{ awaiting: FanTargetMode; startedAt: number } | null>(null)

	const mode: FanTargetMode = state?.mode ?? "curve"
	const selected = state?.target_c ?? 45
	const choices = targetChoices(targetState)
	// The single decision the operator makes: which controller, and (for the
	// dynamic one) which dissipation temperature. Used to highlight exactly one
	// option in the segmented control below.
	const current = currentModeChoice(state)
	const view = switchView(targetState, phase, nowMs)
	// `locked` covers: a write in flight, an un-settled handover, both daemons
	// active, neither active, or an awaiting daemon. No second click can issue a
	// second pfan-mode call while the pair is mid-switch.
	const locked = busy || view.locked

	// A phase expires on its own ceiling, OR as soon as the unified state shows
	// the requested mode in force with exactly one daemon owning the fan. Without
	// the second branch the "Switching" chip would outlive the handover it
	// describes. The verify poll updates `state`; this component only observes it.
	useEffect(() => {
		if (phase === null) return
		const settled = state !== null && state.mode === phase.awaiting && !view.locked
		if (settled || nowMs - phase.startedAt >= SWITCH_SETTLE_MS) setPhase(null)
	}, [phase, state, view.locked, nowMs])

	const ask = (next: Pending) => {
		if (locked) return
		setPending(next)
	}

	const commit = useCallback(() => {
		if (!pending || locked) return
		// Open the settle window and let the parent's single write path do the
		// fetch. The parent re-reads immediately after the POST answers, so the
		// handover is verified against the SAME state the curve card renders.
		setPhase({ awaiting: pending.mode, startedAt: Date.now() })
		onSwitch(pending.mode, pending.mode === "target" ? (pending.targetC as ProFanSetpoint) : undefined)
		setPending(null)
	}, [pending, locked, onSwitch])

	// ---- header badges -----------------------------------------------------
	const badge = (() => {
		if (view.awaiting) return { variant: "warning" as const, text: t`Switching` }
		if (status === "loading" && !state) return { variant: "neutral" as const, text: t`Reading` }
		if (status === "error" && !state) return { variant: "danger" as const, text: t`Unavailable` }
		if (status === "error" && state) return { variant: "warning" as const, text: t`Stale` }
		if (view.locked) return { variant: "warning" as const, text: t`Switching` }
		if (mode === "target") {
			const reach = reachability(targetState)
			if (reach?.unreachable || (state !== null && state.reachable === false)) {
				return { variant: "danger" as const, text: t`Target not held` }
			}
			return { variant: "success" as const, text: t`Dynamic active` }
		}
		return { variant: "neutral" as const, text: t`Curve active` }
	})()

	const freshness = (() => {
		if (lastUpdated === null) return UNKNOWN
		const ageS = Math.max(0, Math.round((nowMs - lastUpdated) / 1000))
		const text = hourWithSeconds(lastUpdated)
		return status === "error" && state ? t`${text} (stale, ${ageS}s ago)` : t`${text} (${ageS}s ago)`
	})()

	// In embedded mode the parent owns the single Card, its header and the
	// "Updated / mode" chip. Repeating a CardTitle here is what made the panel
	// look like two separate control surfaces.
	const rootClass = embedded
		? cn("min-w-0", className)
		: cn("col-span-full min-w-0 p-5 sm:p-6", className)
	const Wrapper = embedded ? "section" : Card

	// In embedded mode the parent's single Card already renders ReadingState /
	// ReadProblem and the header chip. Rendering our own full read-state banner
	// on top of that produced 3-4 duplicate error surfaces on the first paint.
	// Keep the handover notice (it is ours), but let the parent own the read
	// state when there is no state object yet. Standalone mode keeps everything.
	const showReadState = !embedded || state !== null

	return (
		<Wrapper className={rootClass}>
			{!embedded && (
				<CardHeader className="flex flex-col gap-3 p-0 sm:flex-row sm:items-start sm:justify-between">
					<div className="min-w-0 space-y-1.5">
						<div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
							<CardTitle>{title ?? t`Dynamic tuning`}</CardTitle>
							{host && <span className="truncate text-sm text-muted-foreground">{host}</span>}
						</div>
						<CardDescription className="max-w-prose">
							{description ??
								t`Hold the expected dissipation temperature by adjusting fan power to the current load, instead of following a fixed curve.`}
						</CardDescription>
					</div>
					<div className="flex shrink-0 flex-col items-start gap-2 sm:items-end">
						<Badge variant={badge.variant} dot>
							{badge.text}
						</Badge>
						<p className="text-xs text-muted-foreground">
							<span>{t`Updated`}</span>{" "}
							<span className="font-mono tabular-nums text-foreground">{freshness}</span>
						</p>
					</div>
				</CardHeader>
			)}

			<div className={embedded ? "space-y-4" : "mt-5 space-y-4"}>
				{/* ---- read state: loading / error / retry ---- */}
				{showReadState && status === "loading" && !state && !view.awaiting && <ReadState first />}
				{view.awaiting && (
					<StatusSurface severity="info" title={t`Switching the fan controller…`}>
						<p className="text-xs">
							{view.awaiting === "target"
								? t`The ladder daemon is stopping and the dynamic controller is starting. Controls are locked until one owns the fan.`
								: t`The dynamic controller is stopping and the ladder curve with its daily profile timer is resuming. Controls are locked until one owns the fan.`}
						</p>
					</StatusSurface>
				)}
				{showReadState && status === "error" && !view.awaiting && (
					<FaultBanner fault={fault ?? { kind: "unknown" }} write={false} onRetry={onRetry} />
				)}
				{showReadState && writeFault && !view.awaiting && (
					<FaultBanner
						fault={writeFault}
						write
						onRetry={onRetry}
						onDismiss={onDismissWriteFault}
					/>
				)}

				{/* ---- ONE decision: controller + setpoint ----
				    Previously two button groups said the same thing twice:
				    "Curve / Dynamic" and "35 / 45 / 50". Picking a temperature
				    IS picking the dynamic controller, so they are now one
				    segmented control. The outer Card already shows the active
				    badge; this block keeps only the handover ownership strip. */}
				{state !== null && (
				<>
				<fieldset
					disabled={locked}
					aria-busy={locked}
					aria-label={t`Expected temperature`}
					className="min-w-0"
				>
					<legend className="sr-only">{t`Controller`}</legend>
					{/* The word Dynamic stays in the accessible name: it names
					    what the three temperature options actually start. */}
					<span className="sr-only">{t`Dynamic`}</span>
					<div className="flex flex-wrap gap-1 rounded-md border border-border bg-background p-1">
						<ModeChoiceButton
							active={current.kind === "curve" && !view.locked}
							pending={view.awaiting === "curve"}
							disabled={locked || (current.kind === "curve" && !view.locked)}
							onClick={() => ask({ mode: "curve", targetC: selected, kind: "mode" })}
						>
							{t`Curve`}
						</ModeChoiceButton>
						{choices.map((c) => {
							const active = current.kind === "target" && current.targetC === c && !view.locked
							const pendingSetpoint = pending?.kind === "setpoint" && pending.targetC === c
							return (
								<ModeChoiceButton
									key={c}
									active={active}
									pending={pendingSetpoint || (view.awaiting === "target" && c === selected)}
									disabled={locked || (active && !view.locked)}
									onClick={() => ask({ mode: "target", targetC: c, kind: "setpoint" })}
								>
									{c}°C
								</ModeChoiceButton>
							)
						})}
					</div>
					{mode === "curve" && (
						<p className="mt-2 text-xs text-muted-foreground">
							{t`Setpoints apply in Dynamic mode. Choosing one starts the dynamic controller at that temperature.`}
						</p>
					)}
				</fieldset>

				{/* Ownership only matters during a handover; in steady state the
				    outer badge already answers "who owns the fan". */}
				{view.ownership === "transition" && (
					<div className="min-w-0">
						<p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
							{t`Fan ownership`}
						</p>
						<div className="mt-1.5">
							<OwnershipStrip view={view} state={state} />
						</div>
						{view.locked && (
							<p className="mt-1.5 flex items-start gap-1.5 text-xs text-warning-text">
								<LoaderCircleIcon className="mt-0.5 size-3.5 shrink-0 animate-spin" aria-hidden="true" />
								{t`Controls are locked while the handover settles. Repeated clicks would start a second switch.`}
							</p>
						)}
					</div>
				)}

				{/* ---- readings: three numbers + collapsed detail ---- */}
				<div className="space-y-2">
					<div className="flex flex-wrap items-baseline justify-between gap-2">
						<h4 className="text-sm font-semibold">{t`Live readings`}</h4>
						<p className="text-xs text-muted-foreground">
							{t`Sampled every 5s · stale after ${Math.round(LIVE_FRESH_MS / 1000)}s · handover timeout ${Math.round(SWITCH_SETTLE_MS / 1000)}s`}
						</p>
					</div>
					{state ? (
						<LiveBlock state={targetState} nowMs={nowMs} liveFresh={state.live_fresh} />
					) : (
						<StatusSurface severity="muted" title={t`No state on record`} live="off">
							<p className="text-xs">{t`Readings appear once the hub answers.`}</p>
						</StatusSurface>
					)}
				</div>
				</>
				)}
			</div>

			{/* ---- confirmation ---- */}
			<AlertDialog open={pending !== null} onOpenChange={(open) => !open && !busy && setPending(null)}>
				<AlertDialogContent>
					<AlertDialogHeader>
						<AlertDialogTitle>
							{pending?.mode === "curve"
								? t`Return to the curve`
								: pending?.kind === "setpoint" && mode === "target"
									? t`Change the expected temperature`
									: t`Start dynamic tuning`}
						</AlertDialogTitle>
						<AlertDialogDescription>
							{pending?.mode === "curve"
								? t`The dynamic controller will be stopped and the ladder curve with its daily profile timer will resume. Only one controller may own the fan.`
								: t`The ladder daemon and its daily profile timer will be stopped, and the dynamic controller will take over the fan at ${pending?.targetC ?? selected}°C.`}
						</AlertDialogDescription>
					</AlertDialogHeader>
					{pending?.mode === "target" && pending.targetC === 35 && (
						<div className={cn("rounded-md border p-3 text-xs", SEVERITY_TONE.warning)}>
							<p className="flex items-center gap-2 font-semibold">
								<AlertTriangleIcon className="size-3.5" aria-hidden="true" />
								{t`35°C is usually below this chassis's physical floor`}
							</p>
							<p className="mt-1 opacity-90">
								{t`At full speed the fan may still not hold 35°C. The panel will report the floor and the shortfall instead of claiming the target is held.`}
							</p>
						</div>
					)}
					<AlertDialogFooter>
						<AlertDialogCancel disabled={busy}>{t`Cancel`}</AlertDialogCancel>
						<AlertDialogAction
							disabled={busy}
							onClick={(event) => {
								event.preventDefault()
								commit()
							}}
						>
							{busy && <LoaderCircleIcon className="size-3.5 animate-spin" aria-hidden="true" />}
							{t`Confirm`}
						</AlertDialogAction>
					</AlertDialogFooter>
				</AlertDialogContent>
			</AlertDialog>
		</Wrapper>
	)
}

export default FanTargetPanel

/** The poll interval is owned by `useProFanState`; re-exported here only so a
 *  consumer reading this module can see the single cadence without importing
 *  the hook module. */
export const FAN_TARGET_POLL_MS = PRO_FAN_POLL_MS
