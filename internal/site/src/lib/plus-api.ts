import type {
	FanAuditTrail,
	FanCurve,
	FanMode,
	FanModeResult,
	FanState,
	FanTargetMode,
	FanTargetState,
	ProFanModeRequest,
	ProFanState,
} from "@/types"
import { readFanRefusal } from "@/lib/plus-refusals"

/** What a fan write reports back. `applied` means "in force now", never
 *  "accepted": a curve reaches the disk before any daemon has read it, so a body
 *  carrying only `ok` would let a panel render "saved" over a curve the machine
 *  is not running. The union makes that unbypassable — the pending arm cannot be
 *  written with `applied: true`, and its `next_action` is required, so a pending
 *  write always has an outlet and never an "applied" label to fall back on.
 *  Both fan write routes answer with this. */
export const FAN_SAVE_STATUS = {
	applied: "applied",
	pendingRestart: "pending_restart",
} as const

export const FAN_NEXT_ACTION = {
	restartPfand: "restart_pfand",
} as const

export type FanSaveStatus = (typeof FAN_SAVE_STATUS)[keyof typeof FAN_SAVE_STATUS]
export type FanNextAction = (typeof FAN_NEXT_ACTION)[keyof typeof FAN_NEXT_ACTION]

export type CurveSaveResult =
	| {
			applied: true
			needs_pfand_restart: false
			status: typeof FAN_SAVE_STATUS.applied
			next_action?: never
			level: number
			regress_at?: string
	  }
	| {
			applied: false
			needs_pfand_restart: true
			status: typeof FAN_SAVE_STATUS.pendingRestart
			next_action: typeof FAN_NEXT_ACTION.restartPfand
			level: number
			regress_at?: string
	  }

/** The gate a panel branches on: the write is on disk and nothing is running
 *  it. Show the restart outlet here, never render it as saved. */
export function isPendingRestart(result: CurveSaveResult): boolean {
	return result.status === FAN_SAVE_STATUS.pendingRestart
}

async function authorizationHeader(): Promise<Record<string, string>> {
	if (typeof window === "undefined") return {}
	const { pb } = await import("@/lib/api")
	const token = pb.authStore.token
	return token ? { Authorization: token } : {}
}

/** The server answered with a status this panel accepted but a body it cannot read:
 *  empty where a result was promised, or not JSON. Distinct from a network failure,
 *  because the request did reach the hub and may have been applied. */
export class UnreadableResponseError extends Error {
	readonly status: number

	constructor(status: number) {
		super("the server answered in a shape this panel cannot read")
		this.name = "UnreadableResponseError"
		this.status = status
	}
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const authorization = await authorizationHeader()
	const res = await fetch(path, {
		...init,
		headers: { "Content-Type": "application/json", ...(init?.headers ?? {}), ...authorization },
	})
	const text = await res.text()
	if (!res.ok) {
		throw readFanRefusal(res.status, text)
	}
	if (!text) throw new UnreadableResponseError(res.status)
	try {
		return JSON.parse(text) as T
	} catch {
		throw new UnreadableResponseError(res.status)
	}
}

/** The duty, the daemon's state and the curve arrive together, so an editor
 *  cannot be built against a curve read before the write it is about to make. */
export function getFanState(): Promise<FanState> {
	return request<FanState>("/api/plus/fan/state")
}

export function getFanAudit(): Promise<FanAuditTrail> {
	return request<FanAuditTrail>("/api/plus/fan/audit")
}

/** `confirm` is required and has no default: a fan write is a physical
 *  instruction, and the server refuses an unconfirmed one. */
export function setFanLevel(level: number, confirm: boolean): Promise<CurveSaveResult> {
	return request<CurveSaveResult>("/api/plus/fan/level", {
		method: "POST",
		body: JSON.stringify({ level, confirm }),
	})
}

/** Starting the daemon is the only way a curve that reached the disk becomes
 *  behaviour, which is why it is the outlet a pending write needs. */
export function setFanMode(mode: FanMode, confirm: boolean): Promise<FanModeResult> {
	return request<FanModeResult>("/api/plus/fan/mode", {
		method: "POST",
		body: JSON.stringify({ mode, confirm }),
	})
}

/** Every curve field is sent, the emergency edge included. The server rejects
 *  unknown fields and refuses a curve with any field missing, so a partial
 *  payload is a refusal rather than a partial write. */
export function buildCurvePayload(curve: FanCurve, confirm: boolean): FanCurve & { confirm: boolean } {
	return { ...curve, confirm }
}

export function saveCurve(curve: FanCurve, confirm: boolean): Promise<CurveSaveResult> {
	return request<CurveSaveResult>("/api/plus/fan/curve", {
		method: "POST",
		body: JSON.stringify(buildCurvePayload(curve, confirm)),
	})
}

// --- Pro unified control plane ---------------------------------------------
// The single authority for the whole fan surface. One GET carries the applied
// duty, the package temperature, the configured ladder, the controller
// ownership, the dynamic sample and the health flags. Two cards polling two
// endpoints could disagree with each other; nothing above this layer may fetch
// /state or /target any more.
export function getProFanState(): Promise<ProFanState> {
	return request<ProFanState>("/api/plus/fan/pro/state")
}

/** Switch curve <-> target(35/45/50). `confirm` is required and has no default:
 *  this is a physical instruction; the server refuses an unconfirmed one. The
 *  answer is a freshly built unified state, so the panel never has to guess
 *  whether the handover landed. */
export function setProFanMode(req: ProFanModeRequest): Promise<ProFanState> {
	return request<ProFanState>("/api/plus/fan/pro/mode", {
		method: "POST",
		body: JSON.stringify(req),
	})
}

// --- target mode (legacy, retained for older hubs) --------------------------
// The three selectable setpoints are the machine's expected dissipation
// temperatures. The server owns this list (it validates the write), so the
// panel renders `targets` from the response rather than hard-coding it here.
export function getFanTarget(): Promise<FanTargetState> {
	return request<FanTargetState>("/api/plus/fan/target")
}

export function setFanTarget(
	mode: FanTargetMode,
	targetC: number | undefined,
	confirm: boolean
): Promise<FanTargetState> {
	return request<FanTargetState>("/api/plus/fan/target", {
		method: "POST",
		body: JSON.stringify({ mode, target_c: mode === "target" ? targetC : undefined, confirm }),
	})
}
