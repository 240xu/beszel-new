import { describe, expect, test } from "bun:test"
import type { FanCurve, FanState } from "@/types"
import { FAN_REJECT_CODES, type FanRejectCode, readFanRefusal } from "@/lib/plus-refusals"
import {
	centerOf,
	confirmed,
	curveAxis,
	curveBands,
	curveDutyTicks,
	curveEnvelope,
	curveEnvelopeMath,
	curveNextEdge,
	curvePath,
	curveTicks,
	curveTransitions,
	curveX,
	operatingPoint,
	curveWrite,
	dutyAt,
	FAN_DUTIES,
	fanLevelLabel,
	fanRefusal,
	fanRegressView,
	fanWriteOutcome,
	fanWriteRefused,
	fanWriteSettled,
	issueFanWrite,
	levelWrite,
	modeWrite,
	safeCurveDomain,
	thinTicks,
	tickGap,
	trimDuty,
	type CurveSaveResult,
	type FanWrite,
	type FanWriteSettled,
} from "@/lib/plus-fan-view"

/** Narrowing that does not depend on a test having passed: `expect(x.ok)` is a
 *  runtime claim, and the types here are the guarantee that survives a re-spelling. */
function outcomeOf(settled: FanWriteSettled) {
	if (!settled.ok) throw new Error("expected a write that was answered")
	return settled.outcome
}

function refusalOf(settled: FanWriteSettled) {
	if (settled.ok) throw new Error("expected a write that was refused")
	return settled
}

/** The two wire bodies that carry the most dangerous disagreement. They share a
 *  status on purpose: a status-only client reports a broken sensor as a hot
 *  machine, and an operator who believes that cools a host that needs nothing. */
const HOT = {
	status: 503,
	data: { code: "package_too_hot" },
	message: "The package is at or above the emergency edge.",
}
const SENSOR = {
	status: 503,
	data: { code: "temperature_unknown" },
	message: "The package temperature could not be read.",
}

const APPLIED: CurveSaveResult = {
	applied: true,
	needs_pfand_restart: false,
	status: "applied",
	level: 60,
}

const PENDING: CurveSaveResult = {
	applied: false,
	needs_pfand_restart: true,
	status: "pending_restart",
	next_action: "restart_pfand",
	level: 0,
}

const CURVE: FanCurve = {
	idle: 52,
	l0: 30,
	t1: 65,
	l1: 40,
	t2: 72,
	l2: 60,
	t3: 78,
	l3: 80,
	t4: 84,
	l4: 100,
	t5: 88,
	l5: 100,
	emerg: 95,
	e: 40,
	emerg_rel: 8,
	cap: 100,
	trim: 0,
	gain: 100,
	hyst: 2,
	dwell: 5,
	dead: 3,
	iv: 10,
}

type FetchCall = { url: string; method: string; body: unknown }

function stubFetch(responses: { status: number; body: string }[]): { calls: FetchCall[] } {
	const calls: FetchCall[] = []
	let i = 0
	globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
		const r = responses[Math.min(i, responses.length - 1)]
		i++
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
		})
		return Promise.resolve(new Response(r.body, { status: r.status }))
	}) as typeof fetch
	return { calls }
}

function ok(obj: unknown): { status: number; body: string } {
	return { status: 200, body: JSON.stringify(obj) }
}

function state(over: Partial<FanState> = {}): FanState {
	return {
		pfand_active: false,
		level_read: true,
		level: 70,
		level_label: "70%",
		pkg_temp_read: true,
		pkg_temp_c: 50,
		regress_pending: false,
		curve: CURVE,
		...over,
	}
}

describe("the duty label is the server's, not one rebuilt here", () => {
	test("an inconsistent pair is resolved in favour of the server's label", () => {
		// The firmware table can be re-tuned; a label rebuilt from the number
		// would answer 30% for a duty the firmware calls something else.
		expect(fanLevelLabel(state({ level: 30, level_label: "quiet" }))).toBe("quiet")
	})

	test("zero reads as zero percent, because that is what the firmware calls it", () => {
		// `_FSL 0` is the firmware's zero-percent performance state. It is not a
		// handover and nothing on this stack performs one, so a label calling it
		// `auto` would claim an event the reader cannot observe. This suite used to
		// assert the opposite, from a fixture the server has not produced since
		// LevelLabel stopped answering `auto` for a zero.
		expect(fanLevelLabel(state({ level: 0, level_label: "0%" }))).toBe("0%")
		expect(fanLevelLabel(state({ level: 0, level_label: "0%" }))).not.toMatch(/auto/i)
	})

	test("a duty nobody could read has no label rather than a fabricated one", () => {
		const unknown = fanLevelLabel(state({ level_read: false, level: null, level_label: undefined }))
		expect(unknown).toBe(fanLevelLabel(state({ level_read: false, level: null, level_label: undefined })))
		expect(unknown).not.toBe(fanLevelLabel(state({ level: 70, level_label: "70%" })))
		expect(unknown).not.toMatch(/[\d]/)
	})
})

describe("confirming a write", () => {
	test("the confirm flag is the literal true, never a runtime boolean", () => {
		expect(levelWrite(60)).toEqual({ level: 60, confirm: true })
		expect(modeWrite("auto")).toEqual({ mode: "auto", confirm: true })
		expect(curveWrite(CURVE).confirm).toBe(true)
		expect(confirmed()).toBe(true)
	})

	test("a curve body carries every field, so the server cannot read it as partial", () => {
		expect(Object.keys(curveWrite(CURVE)).sort()).toEqual([...Object.keys(CURVE), "confirm"].sort())
	})

	test("every write that leaves the panel leaves with the confirm flag set", async () => {
		const { calls } = stubFetch([ok({ applied: true, needs_pfand_restart: false, status: "applied", level: 60 })])
		await issueFanWrite({ kind: "level", level: 60 })
		await issueFanWrite({ kind: "mode", mode: "auto" })
		await issueFanWrite({ kind: "curve", curve: CURVE })
		expect(calls).toHaveLength(3)
		for (const call of calls) {
			expect(call.method).toBe("POST")
			expect((call.body as { confirm: unknown }).confirm).toBe(true)
		}
		expect(calls.map((c) => c.url)).toEqual(["/api/plus/fan/level", "/api/plus/fan/mode", "/api/plus/fan/curve"])
	})
})

describe("what a write reported", () => {
	test("a write nothing is running is never reported as in force", () => {
		const out = fanWriteOutcome(PENDING)
		expect(out.kind).toBe("pending_restart")
		expect(out.inForce).toBe(false)
		expect(out.needsRestart).toBe(true)
	})

	test("an in-force write is the only kind that offers no restart", () => {
		const out = fanWriteOutcome(APPLIED)
		expect(out.kind).toBe("applied")
		expect(out.inForce).toBe(true)
		expect(out.needsRestart).toBe(false)
	})

	test("a pending write always leaves the operator an outlet", () => {
		expect(fanWriteOutcome(PENDING).nextAction).toBe("restart_pfand")
		expect(fanWriteOutcome(APPLIED).nextAction).toBeNull()
	})

	test("the two kinds can never answer the same way to the same question", () => {
		// The question a panel actually asks: may this be called saved?
		expect(fanWriteOutcome(APPLIED).inForce).toBe(!fanWriteOutcome(PENDING).inForce)
		expect(fanWriteOutcome(APPLIED).needsRestart).toBe(!fanWriteOutcome(PENDING).needsRestart)
	})

	test("a write nothing is running is distinguishable from one that is in force", () => {
		// The wording itself moved to plus-fan-tab.tsx, where it is translated; what
		// stays here is the fact the panel branches on, and the two arms disagree.
		expect(fanWriteOutcome(PENDING).kind).toBe("pending_restart")
		expect(fanWriteOutcome(APPLIED).kind).toBe("applied")
		expect(fanWriteOutcome(PENDING).inForce).toBe(false)
	})

	test("no two outcomes are told apart by the same kind", () => {
		const kinds = [
			fanWriteOutcome(APPLIED).kind,
			fanWriteOutcome(PENDING).kind,
			fanWriteOutcome({ mode: "auto", pfand_active: true }).kind,
			fanWriteOutcome({ mode: "manual", pfand_active: false }).kind,
		]
		expect(new Set(kinds).size).toBe(kinds.length)
	})
})

describe("a daemon change is answered like any other write", () => {
	test("a started daemon produces an outcome, so no banner can be left behind", async () => {
		const { calls } = stubFetch([ok({ mode: "auto", pfand_active: true })])
		const outcome = outcomeOf(fanWriteSettled(await issueFanWrite({ kind: "mode", mode: "auto" })))
		expect(calls[0].url).toBe("/api/plus/fan/mode")
		expect(outcome.kind).toBe("daemon_running")
		expect(outcome.inForce).toBe(true)
		expect(outcome.needsRestart).toBe(false)
		expect(outcome.nextAction).toBeNull()
	})

	test("what is reported is what the server says runs, not what was asked for", async () => {
		// systemctl can exit 0 and leave the daemon down. The request said auto; the
		// answer did not, and the answer is the one the panel may restate.
		stubFetch([ok({ mode: "auto", pfand_active: false })])
		const outcome = outcomeOf(fanWriteSettled(await issueFanWrite({ kind: "mode", mode: "auto" })))
		expect(outcome.kind).toBe("daemon_stopped")
		expect(outcome.inForce).toBe(false)
	})

	test("a daemon change reports no duty, because it programs none", () => {
		expect(fanWriteOutcome({ mode: "auto", pfand_active: true }).level).toBeNull()
		expect(fanWriteOutcome({ mode: "auto", pfand_active: true }).level).not.toBe(0)
	})

	test("a daemon that has answered is never reported as still needing one", () => {
		for (const pfand_active of [true, false]) {
			expect(fanWriteOutcome({ mode: "auto", pfand_active }).needsRestart).toBe(false)
		}
	})

	test("a stopped daemon is not reported as the curve running", () => {
		const stopped = fanWriteOutcome({ mode: "manual", pfand_active: false })
		expect(stopped.kind).toBe("daemon_stopped")
		expect(stopped.inForce).toBe(false)
	})
})

describe("a refused write says whether the last banner still holds", () => {
	const REFUSALS: { write: FanWrite; code: FanRejectCode }[] = [
		{ write: { kind: "mode", mode: "auto" }, code: "internal" },
		{ write: { kind: "level", level: 70 }, code: "package_too_hot" },
		{ write: { kind: "curve", curve: CURVE }, code: "curve_rejected" },
	]

	test("a failed restart drops the banner that asked for the restart", () => {
		const failure = refusalOf(
			fanWriteRefused(REFUSALS[0].write, readFanRefusal(500, JSON.stringify({ data: { code: "internal" } })))
		)
		expect(failure.dropBanner).toBe(true)
		expect(failure.offline).toBe(false)
		expect(failure.refusal?.key).toBe("internal")
	})

	test("a refused duty keeps the banner of the write before it, which is still in force", () => {
		const failure = refusalOf(fanWriteRefused(REFUSALS[1].write, readFanRefusal(503, JSON.stringify(HOT))))
		expect(failure.dropBanner).toBe(false)
		expect(failure.refusal?.key).toBe("package_too_hot")
	})

	test("a duty whose old value could not be restored drops the banner that claimed it", () => {
		// The fan is now holding a duty nobody asked for, so "In force" over it
		// describes a state the server has just said it could not produce.
		const failure = refusalOf(
			fanWriteRefused(REFUSALS[1].write, readFanRefusal(500, JSON.stringify({ data: { code: "rollback_failed" } })))
		)
		expect(failure.refusal?.key).toBe("rollback_failed")
		expect(failure.dropBanner).toBe(true)
	})

	test("an unconfirmed duty drops the banner too, because the fan did not keep it", () => {
		const failure = refusalOf(
			fanWriteRefused(REFUSALS[1].write, readFanRefusal(500, JSON.stringify({ data: { code: "write_unconfirmed" } })))
		)
		expect(failure.refusal?.key).toBe("write_unconfirmed")
		expect(failure.dropBanner).toBe(true)
	})

	test("a curve whose old value could not be restored drops the banner as well", () => {
		for (const code of ["rollback_failed", "write_unconfirmed"] as const) {
			const failure = refusalOf(
				fanWriteRefused(REFUSALS[2].write, readFanRefusal(500, JSON.stringify({ data: { code } })))
			)
			expect(failure.refusal?.key).toBe(code)
			expect(failure.dropBanner).toBe(true)
		}
	})

	test("a device that refused the write outright leaves the last write standing", () => {
		// Nothing moved, so the banner from the write before it still describes
		// the duty in the firmware; dropping it would hide a real state.
		const failure = refusalOf(
			fanWriteRefused(REFUSALS[1].write, readFanRefusal(500, JSON.stringify({ data: { code: "write_failed" } })))
		)
		expect(failure.refusal?.key).toBe("write_failed")
		expect(failure.dropBanner).toBe(false)
	})

	test("a write that lands still settles in force with no banner to drop", () => {
		const settled = fanWriteSettled(APPLIED)
		expect(outcomeOf(settled).kind).toBe("applied")
		expect("dropBanner" in settled).toBe(false)
	})

	test("a request that never left has nothing to say about the last one either", () => {
		const failure = refusalOf(fanWriteRefused(REFUSALS[0].write, new TypeError("fetch failed")))
		expect(failure.offline).toBe(true)
		expect(failure.refusal).toBeNull()
		expect(failure.dropBanner).toBe(true)
	})

	test("every refusal names the key the panel would render", () => {
		for (const { write, code } of REFUSALS) {
			const failure = refusalOf(fanWriteRefused(write, readFanRefusal(500, JSON.stringify({ data: { code } }))))
			expect(failure.refusal?.key).toBe(code)
		}
	})
})

describe("refusals are read by code, never by status", () => {
	test("a hot package and a dead sensor are different answers on one status", () => {
		const hot = fanRefusal(readFanRefusal(503, JSON.stringify(HOT)))
		const sensor = fanRefusal(readFanRefusal(503, JSON.stringify(SENSOR)))
		expect(hot.key).not.toBe(sensor.key)
	})

	test("one code under two statuses is one answer, so the status cannot be doing the work", () => {
		const a = fanRefusal(readFanRefusal(400, JSON.stringify(HOT)))
		const b = fanRefusal(readFanRefusal(503, JSON.stringify(HOT)))
		expect(a.key).toBe(b.key)
		// The one field besides the key that could vary with the status it arrived
		// on, and the only thing a log reader still has to go on.
		expect(a.status).not.toBe(b.status)
		expect(a.detail ?? "").toBe(b.detail ?? "")
	})

	test("one status under two codes is two answers, so the code is doing the work", () => {
		const codes = FAN_REJECT_CODES.map(
			(code) => fanRefusal(readFanRefusal(503, JSON.stringify({ ...HOT, data: { code } }))).key
		)
		expect(new Set(codes).size).toBe(FAN_REJECT_CODES.length)
	})

	test("an identifier this build does not know is not borrowed from its status", () => {
		const seen = fanRefusal(readFanRefusal(503, JSON.stringify({ ...HOT, data: { code: "thermal_profile_t4" } })))
		expect(seen.key).not.toBe(fanRefusal(readFanRefusal(503, JSON.stringify(HOT))).key)
		expect(seen.detail).toContain("thermal_profile_t4")
	})

	test("a refusal raised before classification keeps the status for the log", () => {
		const early = fanRefusal(readFanRefusal(400, JSON.stringify({ status: 400, message: "bad body", data: {} })))
		expect(early.status).toBe(400)
		expect(early.detail).toBeUndefined()
	})

	test("every classified refusal the server can raise reaches a key of its own", () => {
		const keys = FAN_REJECT_CODES.map((code) => fanRefusal(readFanRefusal(500, JSON.stringify({ data: { code } }))).key)
		expect(keys.some((key) => key.length === 0)).toBe(false)
		expect(new Set(keys).size).toBe(FAN_REJECT_CODES.length)
	})

	test("the three ways a write fails after reaching the device are told apart", () => {
		const code = (c: string) => fanRefusal(readFanRefusal(500, JSON.stringify({ data: { code: c } }))).key
		expect(new Set([code("rollback_failed"), code("write_unconfirmed"), code("write_failed")]).size).toBe(3)
	})

	test("the hot and the sensor answer reach keys that are not each other's", () => {
		// The sentences moved to plus-fan-tab.tsx, where they are translated; the
		// guarantee that survives a re-spelling or a translation is that the two
		// codes this module already distinguishes stay distinguished.
		expect(fanRefusal(readFanRefusal(503, JSON.stringify(HOT))).key).toBe("package_too_hot")
		expect(fanRefusal(readFanRefusal(503, JSON.stringify(SENSOR))).key).toBe("temperature_unknown")
	})
})

describe("a refusal with nothing to branch on", () => {
	const STATUSES = [400, 401, 403, 404, 409, 422, 500, 502, 503]
	const bare = (status: number) =>
		fanRefusal(readFanRefusal(status, JSON.stringify({ status, message: "something went wrong" })))

	test("it lands on no known code's key, on any status it might arrive on", () => {
		const known = new Set<string>(FAN_REJECT_CODES)
		for (const status of STATUSES) {
			expect(known.has(bare(status).key)).toBe(false)
		}
	})

	test("every status without a code reaches the same key, so the status cannot be doing the work", () => {
		expect(new Set(STATUSES.map((status) => bare(status).key)).size).toBe(1)
	})

	test("it is told apart from a reason this build simply does not know", () => {
		const unseen = fanRefusal(readFanRefusal(500, JSON.stringify({ data: { code: "thermal_profile_t4" } })))
		expect(bare(500).key).not.toBe(unseen.key)
		expect(unseen.detail).toBe("thermal_profile_t4")
	})

	test("it is one key on every status, so no status can be read as a different fault", () => {
		// The sentence for this key says nothing about the fan, because the wire
		// cannot tell a refusal raised before it read the request from one raised
		// after it acted. That claim is pinned against the wording where the
		// wording now lives, in plus-fan-tab.guard.test.ts.
		expect(new Set(STATUSES.map((status) => bare(status).key))).toEqual(new Set(["unclassified"]))
	})
})

describe("the regress deadline", () => {
	const now = Date.parse("2026-10-19T12:00:00Z")

	test("no regress on record means no countdown at all", () => {
		const view = fanRegressView(state({ regress_pending: false }), now)
		expect(view.kind).toBe("none")
		expect(view.countdown).toBeNull()
	})

	test("a deadline that is absent is not a deadline, and is not counted down", () => {
		// The backend omits regress_at whenever none exists; a zero would
		// serialise as year one and invite a countdown towards it.
		const view = fanRegressView(state({ regress_pending: true, regress_at: undefined }), now)
		expect(view.countdown).toBeNull()
		expect(view.kind).toBe("no_deadline")
	})

	test("a deadline that cannot be read is not counted down either", () => {
		for (const at of ["", "not-a-time", "0000-00-00T00:00:00Z"]) {
			expect(fanRegressView(state({ regress_pending: true, regress_at: at }), now).countdown).toBeNull()
		}
	})

	test("a deadline already past has nothing left to count", () => {
		const view = fanRegressView(state({ regress_pending: true, regress_at: "2026-10-19T11:00:00Z" }), now)
		expect(view.countdown).toBeNull()
		expect(view.kind).toBe("no_deadline")
	})

	test("a real future deadline counts down", () => {
		const view = fanRegressView(state({ regress_pending: true, regress_at: "2026-10-19T12:04:30Z" }), now)
		expect(view.kind).toBe("counting_down")
		expect(view.countdown).toBe("4m 30s")
	})

	test("a countdown is never produced without a pending regress", () => {
		for (const regress_at of [undefined, "2026-10-19T12:04:30Z", "2026-10-19T11:00:00Z"]) {
			expect(fanRegressView(state({ regress_pending: false, regress_at }), now).countdown).toBeNull()
		}
	})
})

describe("the duty whitelist", () => {
	test("every duty the firmware accepts is offered", () => {
		expect(FAN_DUTIES).toContain(100)
		expect(FAN_DUTIES.length).toBe(11)
	})

	test("a duty the firmware refuses is not offered", () => {
		expect(FAN_DUTIES).not.toContain(37)
		expect(FAN_DUTIES).not.toContain(1)
	})
})

test("a newer panel against an older hub is reported as a version skew", () => {
	const view = fanRefusal(
		readFanRefusal(
			400,
			JSON.stringify({ status: 400, message: "invalid body", data: { reason: "unknown_field" } })
		)
	)
	expect(view.key).toBe("version_skew")
	expect(view.detail).toBeUndefined()
})

test("a malformed body is not called a version skew", () => {
	const view = fanRefusal(
		readFanRefusal(400, JSON.stringify({ status: 400, message: "invalid body", data: { reason: "not_json" } }))
	)
	expect(view.key).toBe("unclassified")
})

// A 2xx whose body cannot be read is not proof the request never reached the hub.
// It must not be reported as "offline": the write may have been applied.
test("an unreadable success response is unknown, not offline", async () => {
	const { UnreadableResponseError } = await import("@/lib/plus-api")
	const settled = fanWriteRefused({ kind: "level" } as never, new UnreadableResponseError(200))
	expect(settled).toMatchObject({ ok: false, offline: false, unknown: true })
	expect(settled.ok === false && settled.refusal).toBeNull()
})

test("a genuine network failure stays offline", () => {
	const settled = fanWriteRefused({ kind: "level" } as never, new TypeError("Failed to fetch"))
	expect(settled).toMatchObject({ ok: false, offline: true, unknown: false })
})

// WantFor in agent/plus/curve.go is a step function with inclusive right edges.
// Drawing (T1,L1) pairs as points shifts every band up one, which still looks
// like a curve. These tests compare the drawn shape against a direct port of
// WantFor at every whole degree on the axis, so that class of error cannot ship.
describe("curve outline", () => {
	const curve: FanCurve = {
		idle: 45,
		l0: 25,
		t1: 55,
		l1: 30,
		t2: 65,
		l2: 40,
		t3: 72,
		l3: 50,
		t4: 80,
		l4: 60,
		t5: 88,
		l5: 70,
		emerg: 95,
		e: 100,
		emerg_rel: 5,
		cap: 100,
		trim: 0,
		gain: 0,
		hyst: 2,
		dwell: 5,
		dead: 3,
		iv: 10,
	}

	/** What the drawn bands say the duty is at a temperature. */
	const drawnDutyAt = (tempC: number): number => {
		const bands = curveBands(curve)
		return bands.find((band) => tempC <= band.toC)?.dutyPct ?? bands[bands.length - 1]?.dutyPct ?? 0
	}

	test("the drawn bands agree with WantFor at every whole degree on the axis", () => {
		const { minC, maxC } = curveAxis(curve)
		for (let t = minC; t <= maxC; t++) {
			expect({ t, duty: drawnDutyAt(t) }).toEqual({ t, duty: dutyAt(curve, t) })
		}
	})

	test("a temperature sitting exactly on an edge keeps the lower band's duty", () => {
		// The inclusive-right-edge rule, stated as its own case: at T1 WantFor
		// still returns L1, so the riser to L2 belongs just above it.
		expect(dutyAt(curve, curve.idle)).toBe(curve.l0)
		expect(dutyAt(curve, curve.t1)).toBe(curve.l1)
		expect(dutyAt(curve, curve.t2)).toBe(curve.l2)
		expect(dutyAt(curve, curve.t3)).toBe(curve.l3)
		expect(dutyAt(curve, curve.t4)).toBe(curve.l4)
		expect(dutyAt(curve, curve.t5)).toBe(curve.l5)
	})

	test("the emergency duty takes over at and above the emergency temperature", () => {
		expect(dutyAt(curve, curve.emerg)).toBe(curve.e)
		expect(dutyAt(curve, curve.emerg + 10)).toBe(curve.e)
	})

	test("the axis gives the idle band a width, since L0 holds below the idle edge", () => {
		const axis = curveAxis(curve)
		expect(axis.minC).toBeLessThan(curve.idle)
		expect(axis.maxC).toBeGreaterThan(curve.emerg)
	})

	test("the emergency transition sits inside the plot, not on its right frame", () => {
		// `maxC = emerg` put the transition at x=100, so the terminal duty was a
		// zero-width riser hidden by the frame and an emergency marker drawn there
		// marked the axis end rather than a transition. The axis must extend past it.
		const axis = curveAxis(curve)
		const emergencyX = ((curve.emerg - axis.minC) / (axis.maxC - axis.minC)) * 100
		expect(emergencyX).toBeLessThan(100)
		expect(emergencyX).toBeGreaterThan(0)
	})

	test("a degenerate curve does not divide by zero", () => {
		const flat: FanCurve = { ...curve, idle: 90, t1: 90, t2: 90, t3: 90, t4: 90, t5: 90, emerg: 90 }
		const axis = curveAxis(flat)
		expect(axis.maxC).toBeGreaterThan(axis.minC)
		expect(curvePath(flat)).not.toContain("NaN")
	})

	test("the outline uses right angles only, so it reads as a step function", () => {
		const commands = curvePath(curve).match(/[A-Z]/g) ?? []
		expect(new Set(commands)).toEqual(new Set(["M", "H", "V"]))
	})

	// The test above passed while the chart was wrong for 50 of 55 degrees: it
	// checked the commands were right-angled, and never checked the treads were
	// at the right HEIGHT. This parses the path back into horizontal treads and
	// compares each one against WantFor, which is the only check that would have
	// caught the riser being emitted before the tread instead of after it.
	test("every tread in the drawn path sits at the duty WantFor returns there", () => {
		const path = curvePath(curve)
		const treads: Array<{ x0: number; x1: number; y: number }> = []
		let px = 0
		let py = 0
		for (const token of path.match(/[MHV][^MHV]*/g) ?? []) {
			const numbers = token.slice(1).trim().split(/\s+/).map(Number)
			if (token[0] === "M") {
				px = numbers[0] ?? 0
				py = numbers[1] ?? 0
			} else if (token[0] === "H") {
				treads.push({ x0: px, x1: numbers[0] ?? 0, y: py })
				px = numbers[0] ?? 0
			} else {
				py = numbers[0] ?? 0
			}
		}
		expect(treads.length).toBeGreaterThan(0)

		// The duty drawn at a temperature: the leftmost tread covering that x wins,
		// because the riser sits at the band's right edge and WantFor resolves that
		// edge to the band on its left.
		const dutyDrawnAt = (tempC: number): number | null => {
			const at = xOf(tempC)
			let best: { x0: number; x1: number; y: number } | null = null
			for (const tread of treads) {
				const lo = Math.min(tread.x0, tread.x1)
				const hi = Math.max(tread.x0, tread.x1)
				if (at >= lo - 1e-9 && at <= hi + 1e-9) {
					if (!best || lo < Math.min(best.x0, best.x1)) best = tread
				}
			}
			return best ? 100 - best.y : null
		}

		const axis = curveAxis(curve)
		const span = axis.maxC - axis.minC
		const xOf = (tempC: number) => ((tempC - axis.minC) / span) * 100
		const wrong: Array<{ tempC: number; want: number; drawn: number | null }> = []
		for (let tempC = axis.minC; tempC <= axis.maxC; tempC++) {
			const want = dutyAt(curve, tempC)
			const drawn = dutyDrawnAt(tempC)
			if (drawn !== want) wrong.push({ tempC, want, drawn })
		}
		expect(wrong).toEqual([])
	})

	test("the drawn path ends at the emergency duty, not at the last band", () => {
		// A zero-width riser on the right frame hides the terminal plateau: the
		// chart then shows the last BAND duty as the ceiling when the daemon drives
		// the emergency duty. The path must reach the top of the axis at its right
		// end, not only on the frame border.
		const treads = (curvePath(curve).match(/[MHV][^MHV]*/g) ?? [])
			.filter((token) => token[0] === "H")
			.map((token) => Number(token.slice(1)))
		const topDuty = Math.max(...(curvePath(curve).match(/[MHV][^MHV]*/g) ?? [])
			.filter((token) => token[0] === "V")
			.map((token) => 100 - Number(token.slice(1))))
		expect(topDuty).toBe(curve.e)
		expect(treads.length).toBeGreaterThan(1)
	})

	test("every coordinate stays inside the 0..100 box", () => {
		const numbers = (curvePath(curve).match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
		expect(numbers.length).toBeGreaterThan(0)
		for (const n of numbers) {
			expect(Number.isFinite(n)).toBe(true)
			expect(n).toBeGreaterThanOrEqual(0)
			expect(n).toBeLessThanOrEqual(100)
		}
	})
})

describe("operating point", () => {
	const curve: FanCurve = {
		idle: 45, l0: 25, t1: 55, l1: 30, t2: 65, l2: 40, t3: 72, l3: 50,
		t4: 80, l4: 60, t5: 88, l5: 70, emerg: 95, e: 100,
		emerg_rel: 5, cap: 100, trim: 0, gain: 0, hyst: 2, dwell: 5, dead: 3, iv: 10,
	}

	test("names the band the temperature falls in, and the next jump", () => {
		const at62 = operatingPoint(curve, 62)
		expect(at62).toMatchObject({ tempC: 62, dutyPct: 40, bandIndex: 2 })
		// 62 C is inside the band ending at 65, so the NEXT band ends at 72 and the
		// jump lands at 73 (the first degree that resolves to the higher duty).
		expect(at62?.nextEdgeC).toBe(73)
		expect(at62?.nextDutyPct).toBe(50)
	})

	test("a temperature on an edge stays in the band that ends there", () => {
		// WantFor is inclusive on the right edge: 65 still asks for L2, and the jump
		// to L3 happens at 66. The marker and the caption must agree with that.
		expect(operatingPoint(curve, 65)?.dutyPct).toBe(40)
		expect(operatingPoint(curve, 66)?.dutyPct).toBe(50)
	})

	test("above the last band there is no next edge", () => {
		const hot = operatingPoint(curve, 96)
		expect(hot?.dutyPct).toBe(100)
		expect(hot?.nextEdgeC).toBeNull()
		expect(hot?.nextDutyPct).toBeNull()
	})

	test("an unreadable temperature yields no point rather than zero", () => {
		expect(operatingPoint(curve, null)).toBeNull()
		expect(operatingPoint(curve, Number.NaN)).toBeNull()
	})

	test("marker x and the drawn path use the same mapping", () => {
		const axis = curveAxis(curve)
		for (const tempC of [45, 55, 70, 88, 95]) {
			const expected = ((tempC - axis.minC) / (axis.maxC - axis.minC)) * 100
			expect(curveX(curve, tempC)).toBeCloseTo(expected, 10)
		}
	})
})

// The plot is hand-drawn SVG, so the rulers are the only thing that tells a
// reader which temperature a band edge sits at and which duty a tread is.
// These pin the two properties that make a ruler honest: it names positions
// the curve can actually take, and it covers the whole plotted axis.
describe("axis rulers", () => {
	const curve: FanCurve = {
		idle: 45,
		l0: 25,
		t1: 55,
		l1: 30,
		t2: 65,
		l2: 40,
		t3: 72,
		l3: 50,
		t4: 80,
		l4: 60,
		t5: 88,
		l5: 70,
		emerg: 95,
		e: 100,
		emerg_rel: 90,
		cap: 100,
		trim: 0,
		gain: 0,
		hyst: 2,
		dwell: 5,
		dead: 3,
		iv: 10,
	}

	test("temperature ticks are sorted, unique, and inside the axis", () => {
		const { minC, maxC } = curveAxis(curve)
		const ticks = curveTicks(curve)
		expect(ticks.length).toBeGreaterThan(1)
		expect([...ticks].sort((a, b) => a - b)).toEqual(ticks)
		expect(new Set(ticks).size).toBe(ticks.length)
		for (const t of ticks) {
			expect(t).toBeGreaterThanOrEqual(minC)
			expect(t).toBeLessThanOrEqual(maxC)
		}
		// Every band edge the curve can switch at is named by the ruler.
		for (const edge of [curve.idle, curve.t1, curve.t2, curve.t3, curve.t4, curve.t5, curve.emerg]) {
			expect(ticks).toContain(Math.round(edge))
		}
	})

	test("temperature ticks span the axis, so neither end is unlabelled", () => {
		const { minC, maxC } = curveAxis(curve)
		const ticks = curveTicks(curve)
		expect(ticks[0]).toBe(Math.round(minC))
		expect(ticks[ticks.length - 1]).toBe(Math.round(maxC))
	})

	test("duty ticks name only duties the curve can actually hold", () => {
		const ticks = curveDutyTicks(curve)
		const reachable = new Set([curve.l0, curve.l1, curve.l2, curve.l3, curve.l4, curve.l5, curve.e])
		expect(ticks.length).toBeGreaterThan(0)
		for (const duty of ticks) expect(reachable.has(duty)).toBe(true)
		// Sorted, and no duplicates even when bands share a duty (a flat curve).
		expect([...ticks].sort((a, b) => a - b)).toEqual(ticks)
		expect(new Set(ticks).size).toBe(ticks.length)
	})

	test("a flat curve collapses to one duty tick instead of repeating it", () => {
		const flat: FanCurve = { ...curve, l0: 40, l1: 40, l2: 40, l3: 40, l4: 40, l5: 40, e: 100 }
		expect(curveDutyTicks(flat)).toEqual([40, 100])
	})

	test("duty ticks stay inside the drawable 0..100 box", () => {
		for (const duty of curveDutyTicks(curve)) {
			expect(duty).toBeGreaterThanOrEqual(0)
			expect(duty).toBeLessThanOrEqual(100)
		}
	})
})

// pfand.sh does not drive the step that WantFor returns. It overlays a
// continuous proportional term:
//   w    = clamp((T - center_of(base)) * GAIN, -TRIM, +TRIM)
//   duty = clamp(base + w, 25, CAP)
// and in the emergency branch writes E verbatim with trim = 0. The exports below
// give the panel that control surface instead of a bare staircase. They are kept
// here, beside the WantFor mirror, so a change to one cannot drift from the other.
describe("the control law the daemon actually runs", () => {
	const curve: FanCurve = {
		idle: 45, l0: 25, t1: 55, l1: 30, t2: 65, l2: 40, t3: 72, l3: 50,
		t4: 80, l4: 60, t5: 88, l5: 70, emerg: 95, e: 100,
		emerg_rel: 90, cap: 70, trim: 6, gain: 1, hyst: 2, dwell: 5, dead: 3, iv: 10,
	}

	/** A wholly flat curve: every skeleton duty AND the emergency duty are equal. */
	const flat = (over: Partial<FanCurve> = {}): FanCurve => ({
		...curve, l0: 40, l1: 40, l2: 40, l3: 40, l4: 40, l5: 40, e: 40, ...over,
	})

	/** Every field the maths reads, set to NaN: an unreadable wire value. */
	const unreadable: FanCurve = {
		...curve,
		idle: Number.NaN, t1: Number.NaN, t2: Number.NaN, t3: Number.NaN,
		t4: Number.NaN, t5: Number.NaN, emerg: Number.NaN, e: Number.NaN,
		l0: Number.NaN, l1: Number.NaN, l2: Number.NaN, l3: Number.NaN,
		l4: Number.NaN, l5: Number.NaN, trim: Number.NaN, gain: Number.NaN,
		cap: Number.NaN,
	}

	const numbersIn = (path: string): number[] => (path.match(/-?\d+(\.\d+)?/g) ?? []).map(Number)
	const noNaN = (path: string) => {
		expect(path).not.toContain("NaN")
		expect(path).not.toContain("Infinity")
		for (const n of numbersIn(path)) expect(Number.isFinite(n)).toBe(true)
	}

	describe("centerOf mirrors the shell's duty-keyed table", () => {
		test("L0 centres on IDLE; each later band on the midpoint of its two edges", () => {
			// pfand's `$(( (a+b)/2 ))` truncates, so (45+55)/2 = 50 and (72+80)/2 = 76.
			expect(centerOf(curve, 25)).toBe(45)
			expect(centerOf(curve, 30)).toBe(50)
			expect(centerOf(curve, 40)).toBe(60)
			expect(centerOf(curve, 50)).toBe(68)
			expect(centerOf(curve, 60)).toBe(76)
			expect(centerOf(curve, 70)).toBe(84)
		})

		test("an odd-length band still uses integer (truncated) division", () => {
			const odd: FanCurve = { ...curve, t2: 66 }
			expect(centerOf(odd, 40)).toBe(Math.floor((55 + 66) / 2))
		})

		test("a duty no L names falls through to EMERG, as the shell does", () => {
			expect(centerOf(curve, 100)).toBe(curve.emerg)
			expect(centerOf(curve, 37)).toBe(curve.emerg)
		})

		test("the table is keyed on the DUTY and first match wins, not the band index", () => {
			// A flat curve has six identical duties; center_of resolves every base
			// to L0's centre (IDLE), never each band's own midpoint. Getting this
			// wrong invents six different trim references the daemon never uses.
			const f = flat()
			expect(centerOf(f, 40)).toBe(f.idle)
		})

		test("an unreadable ladder still returns a finite centre", () => {
			expect(Number.isFinite(centerOf(unreadable, 40))).toBe(true)
		})
	})

	describe("trimDuty is the proportional term with the daemon's clamps", () => {
		test("mid-band with a positive offset raises the base by GAIN per degree", () => {
			// 62C, base 40 (band 55..65, centre 60): w = (62-60)*1 = +2.
			expect(trimDuty(curve, 62, 40)).toBe(42)
			expect(trimDuty(curve, 58, 40)).toBe(38)
			expect(trimDuty(curve, 60, 40)).toBe(40)
		})

		test("the proportional term is clamped to +/-TRIM", () => {
			// Centre 60, TRIM 6: beyond 66C / below 54C the duty stops changing.
			expect(trimDuty(curve, 80, 40)).toBe(46)
			expect(trimDuty(curve, 40, 40)).toBe(34)
		})

		test("apply() floors the duty at 25, so a cold low band cannot stop the fan", () => {
			// base 25, centre 45, at 30C: w = -6 (clamped), 25-6 = 19 -> 25.
			expect(trimDuty(curve, 30, 25)).toBe(25)
		})

		test("apply() ceilings the duty at CAP", () => {
			// CAP=70 here; base 70 with +6 would be 76 but is clamped to 70.
			expect(trimDuty(curve, 95, 70)).toBe(70)
		})

		test("GAIN=0 or TRIM=0 contributes nothing, so the duty is the skeleton", () => {
			for (const over of [{ gain: 0 }, { trim: 0 }, { gain: 0, trim: 0 }]) {
				expect(trimDuty({ ...curve, ...over }, 62, 40)).toBe(40)
			}
		})

		test("the emergency duty is written verbatim, bypassing the CAP clamp", () => {
			// pfand sets trim=0 and writes E straight to the register. CAP=70 < E=100
			// is the normal, validated shape; clamping E to CAP here would draw a
			// chart that says emergency cooling is weaker than the daily ceiling.
			expect(trimDuty(curve, 96, 100)).toBe(100)
			expect(trimDuty(curve, 96, 100)).toBeGreaterThan(curve.cap)
		})

		test("negative / zero / NaN config fields are sanitised, never emitted", () => {
			const bad: FanCurve = { ...curve, trim: -5, gain: -3, cap: -10 }
			expect(Number.isFinite(trimDuty(bad, 62, 40))).toBe(true)
			expect(trimDuty(bad, 62, 40)).toBeGreaterThanOrEqual(0)
			expect(trimDuty(bad, 62, 40)).toBeLessThanOrEqual(100)
			expect(Number.isFinite(trimDuty(unreadable, Number.NaN, Number.NaN))).toBe(true)
			expect(trimDuty(unreadable, Number.NaN, Number.NaN)).toBeGreaterThanOrEqual(0)
		})
	})

	describe("curveEnvelopeMath: the control surface", () => {
		test("it uses the very same domain as curveAxis, so the overlay lines up", () => {
			// For every finite (valid) curve the hardened domain must be identical,
			// not merely close: a one-degree shift would put a ramp between the
			// wrong two band rules.
			expect(safeCurveDomain(curve)).toEqual(curveAxis(curve))
			expect(curveEnvelopeMath(curve, curveAxis(curve)).domain).toEqual(curveAxis(curve))
		})

		test("samples are ordered, finite, and duplicated at the band edges", () => {
			const math = curveEnvelopeMath(curve, curveAxis(curve))
			const temps = math.samples.map((s) => s.tempC)
			expect([...temps].sort((a, b) => a - b)).toEqual(temps)
			for (const s of math.samples) {
				for (const v of [s.tempC, s.base, s.centerC, s.trim, s.duty, s.lower, s.upper]) {
					expect(Number.isFinite(v)).toBe(true)
				}
				expect(s.lower).toBeLessThanOrEqual(s.duty)
				expect(s.duty).toBeLessThanOrEqual(s.upper)
				expect(s.upper).toBeGreaterThanOrEqual(s.base)
				expect(s.lower).toBeLessThanOrEqual(s.base)
			}
			// Every interior edge carries two samples with DIFFERENT bases: that is
			// the vertical riser of the skeleton, expressed as data.
			for (const edge of [curve.t1, curve.t2, curve.t3, curve.t4, curve.t5]) {
				const at = math.samples.filter((s) => s.tempC === edge)
				expect(at.length).toBe(2)
				expect(at[0].base).not.toBe(at[1].base)
			}
		})

		test("the +/-TRIM band is exactly 2*TRIM wide where neither clamp bites", () => {
			const band = curveEnvelopeMath(curve, curveAxis(curve)).samples.find(
				(s) => s.bandIndex === 2 && !s.emergency
			)
			expect(band).toBeDefined()
			expect(band!.upper - band!.lower).toBe(2 * curve.trim)
		})

		test("the emergency plateau has zero width and trim 0", () => {
			const top = curveEnvelopeMath(curve, curveAxis(curve)).samples.filter((s) => s.emergency)
			expect(top.length).toBeGreaterThan(0)
			for (const s of top) {
				expect(s.emergency).toBe(true)
				expect(s.trim).toBe(0)
				expect(s.upper).toBe(s.lower)
				expect(s.duty).toBe(curve.e)
				expect(s.bandIndex).toBe(6)
			}
		})

		test("flat is reported when TRIM=0 or GAIN=0, and the band collapses", () => {
			for (const over of [{ trim: 0 }, { gain: 0 }]) {
				const math = curveEnvelopeMath({ ...curve, ...over }, curveAxis(curve))
				expect(math.flat).toBe(true)
				for (const s of math.samples) expect(s.upper).toBe(s.lower)
			}
			expect(curveEnvelopeMath(curve, curveAxis(curve)).flat).toBe(false)
		})

		test("a wholly flat curve still yields a finite, ordered, connected surface", () => {
			const f = flat({ trim: 6, gain: 1 })
			const math = curveEnvelopeMath(f, curveAxis(f))
			expect(math.samples.length).toBeGreaterThan(1)
			for (const s of math.samples) {
				expect(Number.isFinite(s.duty)).toBe(true)
				expect(s.duty).toBeGreaterThanOrEqual(0)
				expect(s.duty).toBeLessThanOrEqual(100)
			}
			// The step skeleton is a horizontal line, but the trim still gives the
			// flat duty a band to breathe in: the picture is no longer a bare line.
			expect(math.flat).toBe(false)
		})

		test("emerg <= t5 (a refused curve) cannot produce NaN or out-of-box paths", () => {
			const deg: FanCurve = { ...curve, t5: 95, emerg: 90, emerg_rel: 85 }
			const env = curveEnvelope(deg)
			for (const path of [env.area, env.upper, env.lower, env.delivered]) noNaN(path)
			for (const n of numbersIn(env.delivered)) {
				expect(n).toBeGreaterThanOrEqual(0)
				expect(n).toBeLessThanOrEqual(100)
			}
		})

		test("a completely unreadable (all-NaN) curve stays drawable and finite", () => {
			const env = curveEnvelope(unreadable)
			for (const path of [env.area, env.upper, env.lower, env.delivered]) noNaN(path)
			expect(env.math.samples.length).toBeGreaterThan(0)
			expect(Number.isFinite(env.math.domain.minC)).toBe(true)
			expect(env.math.domain.maxC).toBeGreaterThan(env.math.domain.minC)
			expect(Number.isFinite(env.math.trim)).toBe(true)
			expect(Number.isFinite(env.math.gain)).toBe(true)
			expect(Number.isFinite(env.math.cap)).toBe(true)
		})

		test("negative and zero config values are clamped to the daemon's ranges", () => {
			const neg: FanCurve = { ...curve, trim: -5, gain: -3, cap: -10 }
			const math = curveEnvelopeMath(neg, curveAxis(neg))
			expect(math.trim).toBe(0)
			expect(math.gain).toBe(0)
			expect(math.cap).toBeGreaterThanOrEqual(25)
			expect(math.flat).toBe(true)
			const zero: FanCurve = { ...curve, trim: 0, gain: 0, cap: 0 }
			const zeroMath = curveEnvelopeMath(zero, curveAxis(zero))
			expect(zeroMath.flat).toBe(true)
			for (const s of zeroMath.samples) expect(Number.isFinite(s.duty)).toBe(true)
		})
	})

	describe("curveEnvelope: ready-to-draw SVG paths", () => {
		const envelope = () => curveEnvelope(curve)
		/** The duty at each point of an `M x y L x y` polyline (y is inverted). The
		 *  regex keeps the command letter, so x is [1] and y is [2]. */
		const dutiesOf = (path: string) =>
			(path.match(/[ML][^ML]*/g) ?? []).map((token) => 100 - Number(token.trim().split(/\s+/)[2]))

		test("every path is finite and stays inside the normalised 0..100 box", () => {
			const env = envelope()
			for (const path of [env.area, env.upper, env.lower, env.delivered, env.skeleton]) {
				noNaN(path)
				for (const n of numbersIn(path)) {
					expect(n).toBeGreaterThanOrEqual(0)
					expect(n).toBeLessThanOrEqual(100)
				}
			}
		})

		test("the skeleton member IS curvePath, in one call, so the two cannot disagree", () => {
			expect(envelope().skeleton).toBe(curvePath(curve))
			expect(envelope().skeleton).toContain("H")
		})

		test("area is a single closed polygon: M, then L only, ending in Z", () => {
			const area = envelope().area
			expect(area.startsWith("M ")).toBe(true)
			expect(area.endsWith(" Z")).toBe(true)
			expect(new Set(area.match(/[A-Z]/g) ?? [])).toEqual(new Set(["M", "L", "Z"]))
			// Upper edge forward + lower edge back = twice the sample count.
			expect((area.match(/L /g) ?? []).length).toBe(2 * envelope().math.samples.length - 1)
		})

		test("the three strokes are open polylines with exactly one point per sample", () => {
			const env = envelope()
			for (const path of [env.upper, env.lower, env.delivered]) {
				expect(path.startsWith("M ")).toBe(true)
				expect(path).not.toContain("Z")
				expect((path.match(/[ML]/g) ?? []).length).toBe(env.math.samples.length)
			}
		})

		test("upper is never below lower at any sample, and delivered sits between", () => {
			const { math } = envelope()
			for (const s of math.samples) {
				expect(s.upper).toBeGreaterThanOrEqual(s.lower)
				expect(s.duty).toBeGreaterThanOrEqual(s.lower)
				expect(s.duty).toBeLessThanOrEqual(s.upper)
			}
		})

		test("with TRIM=0 the band is empty and delivered coincides with the skeleton's duties", () => {
			const env = curveEnvelope({ ...curve, trim: 0 })
			expect(env.flat).toBe(true)
			expect(env.area).toBe("")
			// Both still describe the same step heights (y is inverted: 100 - duty).
			const skeletonY = (curvePath(curve).match(/[MHV][^MHV]*/g) ?? [])
				.filter((token) => token[0] === "M" || token[0] === "V")
				.map((token) => 100 - Number(token.slice(1).trim().split(/\s+/).pop()))
			expect(dutiesOf(env.delivered)).toContain(curve.l0)
			expect(skeletonY).toContain(curve.l0)
		})

		test("a flat curve is still a drawable picture rather than a single bare line", () => {
			const env = curveEnvelope(flat({ trim: 6, gain: 1 }))
			expect(env.flat).toBe(false)
			expect(env.area).not.toBe("")
			noNaN(env.area)
			// The delivered line really varies with temperature: the controller is
			// not frozen even though its skeleton is a horizontal line.
			const duties = dutiesOf(env.delivered)
			expect(new Set(duties).size).toBeGreaterThan(1)
		})

		test("emergency samples sit at E, above CAP, with no trim", () => {
			const math = envelope().math
			const top = math.samples.filter((s) => s.emergency)
			expect(top.length).toBeGreaterThan(0)
			for (const s of top) expect(s.duty).toBe(curve.e)
			expect(curve.e).toBeGreaterThan(curve.cap)
		})
	})

	describe("curveTransitions and curveNextEdge: the real step positions", () => {
		test("the first degree of each duty is the edge + 1, not the NEXT band's edge", () => {
			const transitions = curveTransitions(curve)
			const starts = transitions.filter((t) => !t.emergency).map((t) => t.atC)
			expect(starts).toEqual([41, 46, 56, 66, 73, 81])
			expect(transitions.map((t) => t.duty)).toEqual([25, 30, 40, 50, 60, 70, 100, 100])
		})

		test("the E plateau starts above T5 and the latch edge is its own marker", () => {
			const transitions = curveTransitions(curve)
			const plateau = transitions.find((t) => t.emergency && !t.latch)
			const latch = transitions.find((t) => t.latch)
			expect(plateau?.atC).toBe(curve.t5 + 1)
			expect(latch?.atC).toBe(curve.emerg)
			expect(latch?.emergency).toBe(true)
			expect(latch?.atC).toBeGreaterThan(plateau!.atC)
		})

		test("emerg <= t5 collapses the plateau onto the emergency edge", () => {
			const deg: FanCurve = { ...curve, t5: 95, emerg: 90 }
			const transitions = curveTransitions(deg)
			const plateau = transitions.find((t) => t.emergency)
			expect(plateau?.atC).toBe(deg.emerg)
			expect(transitions.filter((t) => t.latch)).toHaveLength(0)
		})

		test("curveNextEdge names the degree the duty actually changes at", () => {
			// 62C sits in the band ending at 65: the jump to 50% is at 66C.
			expect(curveNextEdge(curve, 62)).toEqual({ atC: 66, duty: 50 })
			// On the edge itself, WantFor is inclusive, so the jump is still ahead.
			expect(curveNextEdge(curve, 65)).toEqual({ atC: 66, duty: 50 })
			// Above T5 the emergency duty already applies: nothing left to jump to.
			expect(curveNextEdge(curve, 90)).toBeNull()
			expect(curveNextEdge(curve, 120)).toBeNull()
		})

		test("operatingPoint exposes the corrected jump while keeping the old fields", () => {
			const point = operatingPoint(curve, 62)!
			expect(point.nextAtC).toBe(66)
			expect(point.nextActualDutyPct).toBe(50)
			// Backward compatibility: the old (misleading) values are unchanged.
			expect(point.nextEdgeC).toBe(73)
			expect(point.nextDutyPct).toBe(50)
			expect(point.nextAtC).toBeLessThan(point.nextEdgeC!)
			// The delivered duty reflects the trim, not just the skeleton.
			expect(point.deliveredPct).toBe(trimDuty(curve, 62, point.dutyPct))
			expect(point.deliveredPct).not.toBe(point.dutyPct)
		})

		test("the last band's old nextEdgeC points past the axis, the corrected one does not", () => {
			// curveBands merges the whole tail into one band ending at maxC, so the
			// legacy field claims a jump past the right frame. The corrected one
			// names the real fall-through at T5 + 1.
			const { maxC } = curveAxis(curve)
			const point = operatingPoint(curve, 87)!
			const legacy = operatingPoint({ ...curve, trim: 0, gain: 0 }, 87)!
			expect(legacy.nextEdgeC).toBeGreaterThan(maxC)
			expect(point.nextAtC).toBe(curve.t5 + 1)
			expect(point.nextActualDutyPct).toBe(curve.e)
		})

		test("an unreadable temperature yields no next edge and no operating point", () => {
			expect(curveNextEdge(curve, Number.NaN)).toBeNull()
			expect(operatingPoint(curve, Number.NaN)).toBeNull()
			expect(curveNextEdge(unreadable, Number.NaN)).toBeNull()
		})

		test("transitions of an all-NaN curve are ordered and finite", () => {
			const transitions = curveTransitions(unreadable)
			expect(transitions.length).toBeGreaterThan(0)
			const ats = transitions.map((t) => t.atC)
			expect([...ats].sort((a, b) => a - b)).toEqual(ats)
			for (const t of transitions) {
				expect(Number.isFinite(t.atC)).toBe(true)
				expect(Number.isFinite(t.duty)).toBe(true)
			}
		})
	})

	describe("rulers: flat curves, overlaps, and malformed values", () => {
		test("a fully flat curve gets a readable ruler bracketed by 0 and 100", () => {
			const ticks = curveDutyTicks(flat())
			expect(ticks).toEqual([0, 40, 100])
			// Not a single bare number floating in an unlabelled box.
			expect(ticks.length).toBeGreaterThan(1)
			expect(ticks[0]).toBe(0)
			expect(ticks[ticks.length - 1]).toBe(100)
			expect(ticks).toContain(40)
		})

		test("a flat curve with trim still has a readable, thinnable ruler", () => {
			const ticks = curveDutyTicks(flat({ trim: 6, gain: 1 }))
			expect(new Set(ticks).size).toBe(ticks.length)
			expect([...ticks].sort((a, b) => a - b)).toEqual(ticks)
			for (const duty of ticks) expect(duty).toBeLessThanOrEqual(100)
		})

		test("includeTrim names duties between the skeleton steps", () => {
			const bare = curveDutyTicks(curve)
			const withTrim = curveDutyTicks(curve, { includeTrim: true })
			expect(withTrim.length).toBeGreaterThan(bare.length)
			// 34 and 46 are the trim bounds of the 40% band; reachable by the daemon.
			expect(withTrim).toContain(34)
			expect(withTrim).toContain(46)
			for (const duty of withTrim) {
				expect(duty).toBeGreaterThanOrEqual(0)
				expect(duty).toBeLessThanOrEqual(100)
			}
		})

		test("the bare call is unchanged: only deduplicated skeleton duties", () => {
			expect(curveDutyTicks(curve)).toEqual([25, 30, 40, 50, 60, 70, 100])
		})

		test("minDutyGap thins overlapping labels and always keeps the top duty", () => {
			const thinned = curveDutyTicks(curve, { minDutyGap: 20 })
			expect(thinned[thinned.length - 1]).toBe(curve.e)
			expect(thinned.length).toBeLessThan(curveDutyTicks(curve).length)
			for (let i = 1; i < thinned.length; i++) {
				expect(thinned[i] - thinned[i - 1]).toBeGreaterThanOrEqual(20)
			}
		})

		test("minTempGap thins the horizontal ruler and keeps both axis ends", () => {
			const bare = curveTicks(curve)
			const thinned = curveTicks(curve, { minTempGap: 15 })
			expect(thinned.length).toBeLessThan(bare.length)
			expect(thinned[thinned.length - 1]).toBe(bare[bare.length - 1])
			for (let i = 1; i < thinned.length; i++) {
				expect(thinned[i] - thinned[i - 1]).toBeGreaterThanOrEqual(15)
			}
		})

		test("tickGap derives gaps from plot geometry without dividing by zero", () => {
			expect(tickGap({})).toEqual({ tempGap: 0, dutyGap: 0 })
			const g = tickGap({ widthPx: 200, heightPx: 100 }, 58)
			expect(g.tempGap).toBeCloseTo((28 / 200) * 58, 3)
			expect(g.dutyGap).toBeCloseTo((28 / 100) * 100, 3)
			// An explicit minimum wins over the geometry-derived one.
			expect(tickGap({ widthPx: 9999, minTempGap: 12 }, 58).tempGap).toBe(12)
			expect(tickGap({ widthPx: 0, heightPx: 0 }).tempGap).toBe(0)
			expect(tickGap({ widthPx: Number.NaN }).tempGap).toBe(0)
		})

		test("widthPx / heightPx de-overlap the rulers automatically", () => {
			const temp = curveTicks(curve, { widthPx: 120 })
			expect(temp.length).toBeLessThanOrEqual(curveTicks(curve).length)
			const duty = curveDutyTicks(curve, { heightPx: 40 })
			expect(duty.length).toBeLessThanOrEqual(curveDutyTicks(curve).length)
			expect(duty[duty.length - 1]).toBe(curve.e)
		})

		test("thinTicks is a stable, gap-preserving, top-anchored filter", () => {
			expect(thinTicks([25, 30, 40, 50, 60, 70, 100], 0)).toEqual([25, 30, 40, 50, 60, 70, 100])
			const thinned = thinTicks([25, 30, 40, 50, 60, 70, 100], 20)
			expect(thinned[thinned.length - 1]).toBe(100)
			for (let i = 1; i < thinned.length; i++) {
				expect(thinned[i] - thinned[i - 1]).toBeGreaterThanOrEqual(20)
			}
			expect(thinTicks([40, 40, 40], 0)).toEqual([40])
			expect(thinTicks([Number.NaN, 30, 30, Number.POSITIVE_INFINITY], 0)).toEqual([30])
			expect(thinTicks([], 10)).toEqual([])
			expect(thinTicks([25, 30], Number.NaN)).toEqual([25, 30])
		})

		test("non-finite and out-of-range duties are dropped, not sorted into the ruler", () => {
			const bad: FanCurve = { ...curve, l2: Number.NaN, l3: -20, l4: 150, e: 100 }
			const ticks = curveDutyTicks(bad)
			expect(ticks.every((d) => Number.isFinite(d))).toBe(true)
			for (const duty of ticks) {
				expect(duty).toBeGreaterThanOrEqual(0)
				expect(duty).toBeLessThanOrEqual(100)
			}
			expect(ticks).not.toContain(-20)
			expect(ticks).not.toContain(150)
		})

		test("an all-NaN curve yields an empty, finite ruler rather than NaN labels", () => {
			const ticks = curveDutyTicks(unreadable)
			expect(ticks).toEqual([])
			expect(curveTicks(unreadable)).toEqual([])
		})

		test("curveDutyTicks with includeTrim on an all-NaN curve stays finite", () => {
			const ticks = curveDutyTicks(unreadable, { includeTrim: true, minDutyGap: 10 })
			expect(ticks.every(Number.isFinite)).toBe(true)
		})
	})
})
