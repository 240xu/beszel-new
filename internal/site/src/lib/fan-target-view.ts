import type { FanTargetMode, FanTargetState, FanTargetLive } from "@/types"
import { FanApiError, type FanBodyReason, type FanRejectCode } from "@/lib/plus-refusals"
import { UnreadableResponseError } from "@/lib/plus-api"
import { UNKNOWN } from "@/lib/plus-metrics"

// ---------------------------------------------------------------------------
// Pure, testable decisions for the dynamic-tuning panel. No React and no lingui
// macro in here: bun test imports this module directly, and the macro cannot be
// resolved there. The words live in the catalog; this module only decides WHICH
// one a state needs, and carries the numbers as data.
// ---------------------------------------------------------------------------

/** The daemon publishes one sample every IV=5s. Six missed samples is long
 *  enough that a healthy reader is never flagged, short enough that a stopped
 *  daemon is caught. A policy, not a measurement. */
export const LIVE_FRESH_MS = 30_000

/** `pfan-mode` stops one daemon and starts another; the mutually-exclusive pair
 *  does not settle in one 10s poll. Keep controls locked until the observed
 *  daemons agree with the requested mode, with a hard ceiling so a daemon that
 *  never comes up cannot wedge the panel forever. */
export const SWITCH_SETTLE_MS = 60_000

/** Why a poll failed. `offline` = request never reached the hub; `unreadable` =
 *  the hub answered in a shape this panel cannot read, so the write may have
 *  landed; `refused` = a named/classified rejection; `unknown` = anything else.
 *  The distinction is the whole point: the old card printed raw `err.message`
 *  for all four, so a version skew and a dead network looked identical. */
export type ReadFaultKind = "offline" | "unreadable" | "refused" | "unknown"

export interface ReadFault {
	kind: ReadFaultKind
	/** HTTP status when the hub answered. */
	status?: number
	/** Closed-set reject code, when one was named. */
	code?: FanRejectCode
	/** Body-shape reason, when the hub rejected the request shape. */
	reason?: FanBodyReason
	/** Raw text for the detail line only. Never the headline. */
	detail?: string
}

export function readFault(err: unknown): ReadFault {
	if (err instanceof FanApiError) {
		return {
			kind: "refused",
			status: err.status,
			code: err.code,
			reason: err.reason,
			detail: err.rawCode ?? err.rawMessage ?? (err.code === undefined ? `HTTP ${err.status}` : undefined),
		}
	}
	if (err instanceof UnreadableResponseError) {
		return { kind: "unreadable", status: err.status }
	}
	if (err instanceof TypeError) {
		// fetch() rejects with TypeError on a network failure / DNS / CORS.
		return { kind: "offline", detail: err.message }
	}
	const message = err instanceof Error ? err.message : String(err)
	return { kind: "unknown", detail: message }
}

/** Whether a refusal says "this panel and the hub disagree about the request
 *  shape" rather than "the fan refused". Mirrors the version-skew wording the
 *  ladder panel already uses. */
export function isVersionSkew(fault: ReadFault): boolean {
	return (
		fault.reason !== undefined &&
		["unknown_field", "body_unreadable", "empty_body", "not_json", "trailing_content", "body_too_large"].includes(
			fault.reason
		)
	)
}

/** Four states the live block can be in. The old card collapsed `no_controller`
 *  and `silent` into `UNKNOWN` cells, which told an operator "the sensor is
 *  broken" when the dynamic controller was simply not running. `stale` keeps
 *  its numbers on screen with a qualifier; `silent` has no numbers to show. */
export type LiveStatus = "fresh" | "stale" | "silent" | "no_controller"

export interface LiveView {
	status: LiveStatus
	/** Epoch ms of the daemon's last sample, when it named one. */
	atMs: number | null
	/** Whole seconds since that sample; null when no timestamp was published. */
	ageS: number | null
	/** A sample older than LIVE_FRESH_MS is real but not current. */
	stale: boolean
}

export function liveView(state: FanTargetState | null, nowMs: number): LiveView {
	if (state === null || state.mode !== "target" || !state.target_active) {
		return { status: "no_controller", atMs: null, ageS: null, stale: false }
	}
	if (!state.live) {
		return { status: "silent", atMs: null, ageS: null, stale: false }
	}
	const at = state.live.at
	const atMs = typeof at === "number" && Number.isFinite(at) ? at * 1000 : null
	const ageS = atMs === null ? null : Math.max(0, Math.round((nowMs - atMs) / 1000))
	// The hub publishes `live_fresh=false` as soon as the sample leaves the
	// freshness window. Honour that flag even when the sample's own `at` is
	// missing or was rewritten, so the "stale" branch stays reachable and the
	// last real reading is shown with a qualifier instead of being discarded.
	const stale = state.live_fresh === false || (ageS !== null && ageS * 1000 > LIVE_FRESH_MS)
	return { status: stale ? "stale" : "fresh", atMs, ageS, stale }
}

/** The daemons are mutually exclusive. `transition` is true while neither side
 *  owns the fan, both own it, or the requested mode's daemon is still down. */
export type Ownership = "ladder" | "target" | "transition"

export interface SwitchView {
	ownership: Ownership
	/** True whenever the panel must refuse a second click. */
	locked: boolean
	/** Human-readable reason codes, as data for the catalog, not as sentences. */
	reasons: Array<"handover" | "both_active" | "none_active" | "awaiting_daemon">
	/** The mode the operator asked for, still being waited on. */
	awaiting: FanTargetMode | null
}

export function switchView(
	state: FanTargetState | null,
	phase: { awaiting: FanTargetMode; startedAt: number } | null,
	nowMs: number
): SwitchView {
	const pending = phase !== null && nowMs - phase.startedAt < SWITCH_SETTLE_MS
	const awaiting = pending ? phase!.awaiting : null
	if (state === null) {
		return {
			ownership: "transition",
			locked: pending,
			reasons: pending ? ["handover"] : [],
			awaiting,
		}
	}
	const ladder = state.ladder_active
	const target = state.target_active
	// During a handover the AWAITED mode decides which daemon must come up, not
	// `state.mode` (which may still be the old one on the first poll after a write).
	const wantsTarget = (awaiting ?? state.mode) === "target"
	const daemonUp = wantsTarget ? target : ladder
	const settled = wantsTarget ? target && !ladder : ladder && !target
	const reasons: SwitchView["reasons"] = []
	if (pending) reasons.push("handover")
	if (ladder && target) reasons.push("both_active")
	if (!ladder && !target) reasons.push("none_active")
	if (!daemonUp) reasons.push("awaiting_daemon")

	// A handover ends as soon as the observed daemons agree with the requested
	// mode. SWITCH_SETTLE_MS is a CEILING, never a minimum: keeping "Switching"
	// up for a fixed 60s after the fan already handed over would be a lie, and
	// would hold the controls hostage for no reason.
	if (pending && settled && state.mode === awaiting) {
		return { ownership: wantsTarget ? "target" : "ladder", locked: false, reasons: [], awaiting: null }
	}
	if (!pending && settled) {
		return { ownership: wantsTarget ? "target" : "ladder", locked: false, reasons: [], awaiting: null }
	}
	// Inconsistent daemon flags are reported for display, but they only LOCK the
	// controls while a switch is still pending. `none_active` is a legitimate
	// steady state (the ladder panel's manual mode stops pfand), so locking on
	// it forever would wedge the panel. The operator must always be able to
	// retry a switch out of a stuck state.
	return {
		ownership: "transition",
		locked: pending,
		reasons,
		awaiting,
	}
}

/** A target that physics cannot hold. `floor_c` is the temperature the chassis
 *  reaches at 100% duty under the current load; the gap is how many degrees the
 *  request is below that floor. `null` when the daemon did not publish a floor. */
export interface Reachability {
	unreachable: boolean
	targetC: number
	floorC: number | null
	gapC: number | null
	atFullSpeed: boolean
	emergency: boolean
}

export function reachability(state: FanTargetState | null): Reachability | null {
	if (state === null || state.mode !== "target" || !state.live) return null
	const live: FanTargetLive = state.live
	const targetC = typeof live.target_c === "number" ? live.target_c : state.target_c
	const floorC = typeof live.floor_c === "number" && Number.isFinite(live.floor_c) ? live.floor_c : null
	const gapC = floorC === null ? null : Math.max(0, Math.round((floorC - targetC) * 10) / 10)
	const emergency =
		typeof live.emergency_c === "number" &&
		typeof live.temp_c === "number" &&
		live.temp_c >= live.emergency_c
	return {
		unreachable: live.reachable === false,
		targetC,
		floorC,
		gapC,
		atFullSpeed: live.duty_pct === 100,
		emergency,
	}
}

// --- value formatters ------------------------------------------------------
// Every formatter funnels through `reported()` so no call site can quietly
// substitute a zero for a missing reading. This is the same gate plus-metrics
// uses; the shape here is narrower because the live block needs qualifiers.

function reported(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null
}

export function fmtTemp(value: number | null | undefined): string {
	const v = reported(value)
	return v === null ? UNKNOWN : `${v.toFixed(1)} °C`
}

export function fmtPct(value: number | null | undefined): string {
	const v = reported(value)
	return v === null ? UNKNOWN : `${v.toFixed(1)}%`
}

export function fmtSignedPct(value: number | null | undefined): string {
	const v = reported(value)
	if (v === null) return UNKNOWN
	return `${v > 0 ? "+" : ""}${v.toFixed(1)}%`
}

/** The three setpoints are published by the hub and validated on write. Only
 *  fall back to the documented default when the response is missing entirely. */
export function targetChoices(state: FanTargetState | null): number[] {
	const choices = state?.targets
	return Array.isArray(choices) && choices.length > 0 ? choices : [35, 45, 50]
}
