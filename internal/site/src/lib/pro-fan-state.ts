import { t } from "@lingui/core/macro"
import { useCallback, useEffect, useRef, useState } from "react"
import { getProFanState, setProFanMode } from "@/lib/plus-api"
import { readFault, type ReadFault } from "@/lib/fan-target-view"
import type { FanCurve, FanState, FanTargetState, ProFanSetpoint, ProFanState } from "@/types"

// ---------------------------------------------------------------------------
// Pro unified state — ONE request, ONE poller, ONE truth object.
//
// Before this module the surface had two independent pollers: `useFanState()`
// read /api/plus/fan/state on a 10s timer, and FanTargetPanel read
// /api/plus/fan/target on its own 10s timer. Two responses sampled at different
// instants were rendered side by side as if they described the same machine,
// so the duty, the temperature, the mode and the daemon ownership could all
// contradict each other. This module is the only place that fetches.
//
// It also owns the write path for mode switches. `commitMode` returns the
// freshly built unified state (the POST answers with the same shape as the GET),
// so a switch never leaves the panel showing a guess about the handover.
// ---------------------------------------------------------------------------

export type ReadStatus = "loading" | "ready" | "error"

export interface ProFanSnapshot {
	/** The last readable state. Kept on a failed poll so a flaky read does not
	 *  blank the panel and throw away the only evidence the operator has. */
	state: ProFanState | null
	status: ReadStatus
	fault: ReadFault | null
	/** Epoch ms of the last successful read. */
	lastUpdated: number | null
	/** A write in flight (mode/setpoint switch). */
	busy: boolean
	/** Classified failure of the most recent write, if any. */
	writeFault: ReadFault | null
	/** Re-read now (retry button, or after a write settles). */
	retry: () => void
	/** Switch curve <-> target(35/45/50). Resolves true when the hub answered. */
	commitMode: (mode: ProFanState["mode"], targetC?: ProFanSetpoint) => Promise<boolean>
	clearWriteFault: () => void
	/** Epoch ms, ticking once a second. The live/staleness clock lives here so
	 *  no child component starts a second timer. */
	nowMs: number
}

export const PRO_FAN_POLL_MS = 10_000

/** One poller, one clock. `getProFanState` is a module-level function, so its
 *  identity is stable and does not restart the effect on every render. */
export function useProFanState(intervalMs: number = PRO_FAN_POLL_MS): ProFanSnapshot {
	const [state, setState] = useState<ProFanState | null>(null)
	const [status, setStatus] = useState<ReadStatus>("loading")
	const [fault, setFault] = useState<ReadFault | null>(null)
	const [lastUpdated, setLastUpdated] = useState<number | null>(null)
	const [writeFault, setWriteFault] = useState<ReadFault | null>(null)
	const [busy, setBusy] = useState(false)
	const [nonce, setNonce] = useState(0)
	const [nowMs, setNowMs] = useState(() => Date.now())

	// A monotonically increasing epoch for the last WRITE. A GET that started
	// before that write must never overwrite the POST's fresher snapshot, even
	// if it resolves late (the public tunnel has been measured at 10-40s).
	// `live` alone was not enough: the old effect's cleanup only runs on the
	// render after `setNonce`, so an in-flight GET could still pass `live=true`.
	const writeEpoch = useRef(0)

	useEffect(() => {
		let live = true
		const read = () => {
			const startedAfterWrite = writeEpoch.current
			getProFanState()
				.then((next) => {
					if (!live) return
					if (startedAfterWrite !== writeEpoch.current) return
					setState(next)
					setStatus("ready")
					setFault(null)
					setLastUpdated(Date.now())
					// A successful read proves the hub is readable again, so a
					// standing "the change may already have landed" warning must
					// not outlive its claim. Clearing it HERE (not in a
					// [status] effect) is what makes it work after a failed
					// write, where status never leaves "ready".
					setWriteFault(null)
				})
				.catch((err: unknown) => {
					if (!live) return
					if (startedAfterWrite !== writeEpoch.current) return
					setStatus("error")
					setFault(readFault(err))
				})
		}
		read()
		const timer = setInterval(() => {
			// Do not poll while a write is in flight: the POST response is the
			// freshest state and an interleaved GET only adds a stale window.
			if (!busy) read()
		}, intervalMs)
		return () => {
			live = false
			clearInterval(timer)
		}
	}, [intervalMs, nonce, busy])

	// Age/staleness and the handover settle window need a ticking clock, but only
	// ONE for the whole surface. 1s keeps "N seconds ago" honest without
	// re-rendering on every frame.
	useEffect(() => {
		const timer = setInterval(() => setNowMs(Date.now()), 1000)
		return () => clearInterval(timer)
	}, [])

	const retry = useCallback(() => {
		setStatus("loading")
		setFault(null)
		setNonce((n) => n + 1)
	}, [])

	const clearWriteFault = useCallback(() => setWriteFault(null), [])

	const commitMode = useCallback(async (mode: ProFanState["mode"], targetC?: ProFanSetpoint) => {
		// Invalidate every GET that started before this write, including one
		// already in flight.
		writeEpoch.current += 1
		const epoch = writeEpoch.current
		setBusy(true)
		setWriteFault(null)
		try {
			const next = await setProFanMode({
				mode,
				target_c: mode === "target" ? targetC : undefined,
				confirm: true,
			})
			if (epoch !== writeEpoch.current) return false
			setState(next)
			setStatus("ready")
			setFault(null)
			setLastUpdated(Date.now())
			// Force one immediate re-read: pfan-mode stops/starts units
			// asynchronously, so the answer to this POST can still describe the
			// pre-handover daemon flags. The verify poll, not this snapshot, is
			// what finally ends the transition lock.
			setNonce((n) => n + 1)
			return true
		} catch (err: unknown) {
			if (epoch !== writeEpoch.current) return false
			setWriteFault(readFault(err))
			return false
		} finally {
			if (epoch === writeEpoch.current) setBusy(false)
		}
	}, [])

	return {
		state,
		status,
		fault,
		lastUpdated,
		busy,
		writeFault,
		retry,
		commitMode,
		clearWriteFault,
		nowMs,
	}
}

// --- pure projections ------------------------------------------------------
// These are NOT a second source of truth. They project the one ProFanState into
// the shapes the two legacy view modules already understand, so the curve
// editor, the write dialog and the live block can keep their tested logic
// without any of them fetching or inventing a field.

/** A finite number or null. Zero is a legal duty/temperature, so a missing read
 *  must never be substituted with 0. */
export function reported(value: number | null | undefined): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null
}

/** The configured ladder, or null when the hub published an empty/absent one.
 *  The backend sends `{}` rather than `null` for "no curve on record". */
export function proCurve(state: ProFanState | null): FanCurve | null {
	const curve = state?.curve
	if (!curve || typeof curve !== "object") return null
	const keys: Array<keyof FanCurve> = [
		"idle", "l0", "t1", "l1", "t2", "l2", "t3", "l3", "t4", "l4", "t5", "l5",
		"emerg", "e", "emerg_rel", "cap", "trim", "gain", "hyst", "dwell", "dead", "iv",
	]
	for (const key of keys) {
		if (!Number.isFinite((curve as Record<string, unknown>)[key])) return null
	}
	return curve as FanCurve
}

/** Derive the three-way failsafe reason from the two read flags, matching
 *  `failsafeReason()` in internal/hub/api_plus.go. Used when an older hub does
 *  not publish `failsafe_reason` itself, so the panel never claims both
 *  readings failed when only one did. */
function fallbackFailsafeReason(state: ProFanState): FanState["failsafe_reason"] {
	const levelBad = !state.level_read
	const tempBad = !state.pkg_temp_read
	if (levelBad && tempBad) return "level_and_temperature_unreadable"
	if (levelBad) return "level_unreadable"
	if (tempBad) return "temperature_unreadable"
	return ""
}

/** Project the unified state into the legacy `FanState` shape consumed by
 *  `fanLevelLabel`, `fanRegressView` and the curve editor's diff. Duty is the
 *  READ-BACK `duty_pct`, never `skeleton_pct` / `delivered_pct`. */
export function toFanState(state: ProFanState | null): FanState | null {
	if (state === null) return null
	const duty = reported(state.duty_pct)
	const temp = reported(state.temp_c)
	return {
		pfand_active: state.ladder_active,
		level_read: state.level_read && duty !== null,
		level: duty,
		level_label: duty === null ? undefined : `${duty}%`,
		pkg_temp_read: state.pkg_temp_read && temp !== null,
		pkg_temp_c: temp,
		regress_pending: state.regress_pending,
		regress_at: state.regress_at ?? undefined,
		thermal_floor_armed: state.thermal_floor_armed,
		health: state.health,
		failsafe_reason: state.failsafe_reason ?? fallbackFailsafeReason(state),
		breaker_open: state.breaker_open,
		curve: proCurve(state),
	}
}

/** Project into the legacy `FanTargetState` consumed by `liveView`,
 *  `reachability`, `switchView` and `targetChoices`. `live` is the unified
 *  state's gated sample; in curve mode it is null by construction. */
export function toFanTargetState(state: ProFanState | null): FanTargetState | null {
	if (state === null) return null
	const live = state.live
	return {
		mode: state.mode,
		target_c: state.target_c,
		targets: state.targets,
		ladder_active: state.ownership.ladder,
		target_active: state.ownership.target,
		profile_timer_active: state.ownership.timer,
		// Keep a non-empty sample even when `live_fresh` is false: the hub may
		// retain the last reading past the freshness window, and `liveView`
		// uses its `at` to report "stale" while still showing the numbers.
		live_fresh: state.live_fresh,
		live: live && Object.keys(live).length > 0
			? {
					target_c: live.target_c,
					temp_c: live.temp_c,
					temp_ema_c: live.temp_ema_c,
					cpu_pct: live.cpu_pct,
					duty_pct: live.duty_pct,
					feedforward_pct: live.feedforward_pct,
					trim_pct: live.trim_pct,
					reachable: live.reachable,
					floor_c: reported(live.floor_c) ?? reported(state.floor_c),
					emergency_c: live.emergency_c,
					at: live.at,
				}
			: undefined,
	}
}

/** Which duty the plot may mark as the operating point. In target mode there is
 *  NO curve operating point — the ladder is configured but not executing — so
 *  this returns null and the caller must not draw a marker. In curve mode the
 *  point is the real read-back duty; the two predictions are carried separately
 *  so the panel can show the gap instead of silently plotting a model. */
export interface ProOperatingPoint {
	tempC: number
	dutyPct: number
	skeletonPct: number | null
	deliveredPct: number | null
	/** Signed difference `duty_pct - skeleton_pct`. Null when no prediction. */
	skeletonGap: number | null
}

export function proOperatingPoint(state: ProFanState | null): ProOperatingPoint | null {
	if (state === null) return null
	if (state.mode === "target" || !state.curve_active) return null
	const tempC = reported(state.temp_c)
	const dutyPct = reported(state.duty_pct)
	if (tempC === null || dutyPct === null) return null
	const skeletonPct = reported(state.skeleton_pct)
	const deliveredPct = reported(state.delivered_pct)
	return {
		tempC,
		dutyPct,
		skeletonPct,
		deliveredPct,
		skeletonGap: skeletonPct === null ? null : Math.round((dutyPct - skeletonPct) * 10) / 10,
	}
}

/** The three published setpoints. Falls back to the documented list only when
 *  the response omitted them entirely. */
export function proTargetChoices(state: ProFanState | null): number[] {
	const choices = state?.targets
	return Array.isArray(choices) && choices.length > 0 ? choices : [35, 45, 50]
}

// --- single-selector model -------------------------------------------------
// The panel used to offer TWO groups of buttons: "Curve / Dynamic" for the
// controller, and "35 / 45 / 50" for the setpoint. They are one decision, not
// two: picking a temperature IS picking the dynamic controller. Collapsing
// them into a single choice is what removes the duplicated mode vocabulary.

/** One of the four mutually exclusive choices on the control plane. */
export type FanModeChoice =
	| { kind: "curve" }
	| { kind: "target"; targetC: ProFanSetpoint }

/** Which choice the machine is currently running. */
export function currentModeChoice(state: ProFanState | null): FanModeChoice {
	if (state === null || state.mode === "curve") return { kind: "curve" }
	const c = state.target_c
	return { kind: "target", targetC: c === 35 || c === 45 || c === 50 ? c : 45 }
}

export function proPlaneTitle(): string {
	return t`Fan control plane`
}

export function proPlaneDescription(): string {
	return t`Extension of upstream Beszel: one control plane for the curve and the dynamic controller, read from a single state.`
}
