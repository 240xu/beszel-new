import type { FanCurve } from "@/types"

/**
 * The control law the daemon actually runs, and the drawing primitives for it.
 *
 * `WantFor` (agent/plus/curve.go) is only the SKELETON. pfand.sh overlays a
 * continuous proportional term on it:
 *
 *   base   = want_for(T)                       // the step the panel draws
 *   centre = center_of(base)                  // mid-temperature of that band
 *   w      = clamp((T - centre) * GAIN, -TRIM, +TRIM)
 *   duty   = clamp(base + w, 25, CAP)         // apply(): floor 25, ceiling CAP
 *
 * In the emergency branch pfand sets `trim = 0`, latches, and writes E directly
 * (bypassing apply's CAP clamp), so that plateau has no proportional term at all.
 * The step outline in `curvePath` therefore describes the *centre* of a band the
 * daemon may deliver, not the duty it delivers: a fan one band behind its
 * instantaneous target, or one running a few percent off its skeleton, is the
 * controller working as configured. This module exports the maths for the band
 * of duties the controller can occupy; `curveEnvelope` in plus-fan-view.ts turns
 * it into SVG paths in the same 0..100 box as `curvePath`.
 *
 * No imports from plus-fan-view on purpose: this file is the leaf of the
 * dependency graph, so the axis maths and the control law can be tested on their
 * own with malformed fixtures.
 */

/** The temperature window a curve is drawn over. */
export interface EnvelopeDomain {
	minC: number
	maxC: number
}

/** One point on the control surface, at a temperature where the shape can bend. */
export interface CurveEnvelopeSample {
	/** Celsius. Duplicated at band edges: the skeleton jumps there. */
	tempC: number
	/** Skeleton duty from WantFor at this temperature. */
	base: number
	/** center_of(base), the reference the proportional term measures from. */
	centerC: number
	/** Proportional term after the +/-TRIM clamp. Zero in the emergency band. */
	trim: number
	/** Duty delivered in steady state, after apply()'s [25, CAP] clamp. */
	duty: number
	/** Lowest duty the controller can occupy here (base - TRIM, clamped). */
	lower: number
	/** Highest duty the controller can occupy here (base + TRIM, clamped). */
	upper: number
	/** True once the emergency latch owns the fan, where trim is forced to 0. */
	emergency: boolean
	/** 0..5 for the L0..L5 skeleton bands, 6 for the emergency plateau. */
	bandIndex: number
}

/** The parameterised control surface, before it is turned into SVG paths. */
export interface CurveEnvelopeMath {
	domain: EnvelopeDomain
	/** TRIM after sanitising NaN / negative / out-of-range values. */
	trim: number
	/** GAIN after sanitising. */
	gain: number
	/** CAP after sanitising. */
	cap: number
	samples: CurveEnvelopeSample[]
	/** The envelope has no width: TRIM=0, GAIN=0, or the curve is emergency-only. */
	flat: boolean
}

/** Mirrors curveMinDuty / curveMaxTrim / curveMaxGain / curveMaxDuty in
 *  agent/plus/curve.go, and apply()'s hard floor in pfand.sh. */
const DUTY_FLOOR = 25
const DUTY_CEILING = 100
const MAX_TRIM = 30
const MAX_GAIN = 10

function finite(value: number, fallback: number): number {
	return Number.isFinite(value) ? value : fallback
}

function clamp(value: number, lo: number, hi: number): number {
	return Math.min(hi, Math.max(lo, value))
}

/** A config field that must be finite AND inside the daemon's validated range. */
function param(value: number, fallback: number, lo: number, hi: number): number {
	return clamp(finite(value, fallback), lo, hi)
}

function round(value: number, places = 4): number {
	const factor = 10 ** places
	return Math.round(value * factor) / factor
}

/**
 * De-overlap a ruler, expressed in the units of its values (duty percent or
 * degrees Celsius).
 *
 * Greedy from the TOP down: the highest value (the emergency duty, or the end of
 * the axis) is always kept, and a lower one is kept only when it is at least
 * `minGap` below the last kept value. A gap of 0 keeps everything, so callers
 * that have no geometry to offer get the honest, unmodified ruler back.
 * Non-finite values are dropped rather than poisoning the sort.
 *
 * This is the shape behind both rulers' overlap handling: a hand-drawn ruler
 * with evenly spread labels collides long before it runs out of distinct values.
 */
export function thinTicks(values: ReadonlyArray<number>, minGap = 0): number[] {
	const gap = Math.max(0, Number.isFinite(minGap) ? minGap : 0)
	const descending = [...new Set(values.filter((value) => Number.isFinite(value)))].sort((a, b) => b - a)
	const kept: number[] = []
	for (const value of descending) {
		if (kept.length === 0 || kept[kept.length - 1]! - value >= gap - 1e-9) kept.push(value)
	}
	return kept.reverse()
}

/**
 * A hardened version of the plot axis.
 *
 * For a valid curve this is bit-for-bit the old `curveAxis`: the low end sits
 * below IDLE so L0 gets a tread, and the high end sits past EMERG so the
 * emergency plateau gets width. The differences only show on inputs the
 * validator would refuse: NaN fields are substituted rather than poisoning the
 * whole path, a reversed temperature ladder cannot produce a backwards x, and
 * a collapsed range still yields a strictly increasing 1-degree window.
 */
export function safeCurveDomain(curve: FanCurve): EnvelopeDomain {
	const idle = finite(curve.idle, 0)
	const t5 = finite(curve.t5, idle)
	const emerg = finite(curve.emerg, t5 + 1)
	const spread = Math.max(emerg, t5) - idle
	// No abs(): identical to curveAxis for EVERY finite input, so the overlay
	// lands in exactly the same box as curvePath. The abs() variant diverged on
	// a reversed ladder.
	const pad = Math.max(1, Math.round(spread * 0.08))
	const minC = idle - pad
	const maxC = Math.max(emerg, t5 + 1) + pad
	return maxC > minC ? { minC, maxC } : { minC, maxC: minC + 1 }
}

/**
 * A faithful port of `center_of` in pfand.sh.
 *
 * Two details matter and both are easy to get wrong:
 *  - the table is keyed on the DUTY VALUE, not the band index, and the shell
 *    case matches FIRST WINS in L0..L5 order. A flat curve (all L equal) gets
 *    IDLE as the centre everywhere, not each band's own midpoint.
 *  - the midpoints use integer division (Go/shell `$(( (a+b)/2 ))` truncates),
 *    so this is floor, not a 0.5-degree average.
 * A duty that matches no band (E, or an unbandable duty) falls through to EMERG,
 * which is exactly why pfand pins the trim at -TRIM for such a base.
 */
export function centerOf(curve: FanCurve, baseDuty: number): number {
	const idle = finite(curve.idle, 0)
	const t1 = finite(curve.t1, idle)
	const t2 = finite(curve.t2, t1)
	const t3 = finite(curve.t3, t2)
	const t4 = finite(curve.t4, t3)
	const t5 = finite(curve.t5, t4)
	const emerg = finite(curve.emerg, t5 + 1)
	const mid = (a: number, b: number) => Math.floor((a + b) / 2)

	const table: ReadonlyArray<readonly [number, number]> = [
		[curve.l0, idle],
		[curve.l1, mid(idle, t1)],
		[curve.l2, mid(t1, t2)],
		[curve.l3, mid(t2, t3)],
		[curve.l4, mid(t3, t4)],
		[curve.l5, mid(t4, t5)],
	]
	for (const [duty, centerC] of table) {
		if (Number.isFinite(duty) && duty === baseDuty) return centerC
	}
	return emerg
}

/**
 * The duty pfand delivers at one temperature once the skeleton is stable.
 *
 * This is the steady-state target, not a guarantee about the instantaneous
 * reading: pfand raises the trim immediately but bleeds it down one point per
 * DWELL ("快升慢降"), and gates downshifts on HYST + DWELL. `curveEnvelopeMath`
 * uses the +/-TRIM bounds around this line to show exactly that uncertainty.
 *
 * `baseDuty` comes straight from WantFor. That matters for the emergency band:
 * real configs have CAP below E (e.g. CAP=70, E=100), and pfand writes E
 * directly to the register with `trim = 0`, bypassing apply()'s CAP clamp. So a
 * base of E must return E, NOT CAP. Modelling that from the duty value (rather
 * than a `tempC >= EMERG` check) also keeps the T5..EMERG fall-through correct,
 * where WantFor already returns E before the latch edge.
 */
export function trimDuty(curve: FanCurve, tempC: number, baseDuty: number): number {
	const e = clamp(finite(curve.e, DUTY_CEILING), 0, DUTY_CEILING)
	const cap = param(curve.cap, DUTY_CEILING, DUTY_FLOOR, DUTY_CEILING)
	const base = clamp(finite(baseDuty, 0), 0, DUTY_CEILING)
	// The latched emergency duty is delivered verbatim: no trim, no CAP clamp.
	// Validate() enforces E > CAP, so on a valid curve no L0..L5 equals E and
	// `base === E` unambiguously identifies the emergency band. WantFor already
	// returns E for the whole T5..EMERG fall-through, so this also covers it.
	if (base === e && e > cap) return e
	const trim = param(curve.trim, 0, 0, MAX_TRIM)
	const gain = param(curve.gain, 0, 0, MAX_GAIN)
	const centerC = centerOf(curve, base)
	const t = finite(tempC, centerC)
	// GAIN=0 (or TRIM=0) contributes nothing, so the delivered duty is the base.
	const activeTrim = gain > 0 ? trim : 0
	const w = clamp((t - centerC) * gain, -activeTrim, activeTrim)
	let duty = Math.max(DUTY_FLOOR, base + w)
	duty = Math.min(cap, duty)
	return round(clamp(duty, 0, DUTY_CEILING))
}

/** One temperature at which the delivered duty actually CHANGES. */
export interface CurveTransition {
	/** First whole degree that resolves to `duty`. */
	atC: number
	/** The duty WantFor returns from `atC` on. */
	duty: number
	/** 0..5 for the L0..L5 skeleton bands, 6 for the emergency duty. */
	bandIndex: number
	/** True for the emergency-duty plateau. */
	emergency: boolean
	/** True for the emergency LATCH edge (EMERG), which is a distinct point from
	 *  the start of the E plateau when EMERG > T5. pfand latches here and only
	 *  releases below EMERG_REL. */
	latch: boolean
}

/**
 * The true step positions of WantFor, in whole degrees.
 *
 * `curveBands` in plus-fan-view.ts lumps the whole span from T5 to the axis end
 * into ONE band whose `toC` is `maxC` and whose duty is E. That is fine for
 * drawing a tread, but it makes `operatingPoint.nextEdgeC` report `maxC + 1`
 * as the temperature of the jump to E. WantFor has no such degree: everything
 * above T5 falls through to E, so the jump is at T5 + 1 (or at EMERG when
 * EMERG <= T5, because `>= EMERG` is checked first). A caption saying
 * "next 103°C → 100%" while the daemon switches at 89°C is a real error.
 *
 * This returns the first degree of each duty plus the latch edge as its own
 * marker, so a caller can place both the step risers and the destructive
 * EMERG line without guessing.
 */
export function curveTransitions(curve: FanCurve): CurveTransition[] {
	const idle = finite(curve.idle, 0)
	const t1 = finite(curve.t1, idle)
	const t2 = finite(curve.t2, t1)
	const t3 = finite(curve.t3, t2)
	const t4 = finite(curve.t4, t3)
	const t5 = finite(curve.t5, t4)
	const emerg = finite(curve.emerg, t5 + 1)
	const e = clamp(finite(curve.e, DUTY_CEILING), 0, DUTY_CEILING)
	const duties = [curve.l0, curve.l1, curve.l2, curve.l3, curve.l4, curve.l5].map((value) =>
		clamp(finite(value, 0), 0, DUTY_CEILING)
	)

	const domain = safeCurveDomain(curve)
	const plateauStart = Math.min(emerg, t5 + 1)
	const starts = [domain.minC, idle + 1, t1 + 1, t2 + 1, t3 + 1, t4 + 1]
	const transitions: CurveTransition[] = duties.map((duty, bandIndex) => ({
		atC: starts[bandIndex]!,
		duty,
		bandIndex,
		emergency: false,
		latch: false,
	}))
	transitions.push({ atC: plateauStart, duty: e, bandIndex: 6, emergency: true, latch: false })
	if (emerg > plateauStart) {
		transitions.push({ atC: emerg, duty: e, bandIndex: 6, emergency: true, latch: true })
	}
	return transitions
		.filter((entry) => Number.isFinite(entry.atC))
		.sort((a, b) => a.atC - b.atC || Number(a.latch) - Number(b.latch))
}

/** The corrected "next jump" for a temperature. */
export interface CurveNextEdge {
	/** First whole degree that resolves to a different duty. */
	atC: number
	/** The duty that jump lands on. */
	duty: number
}

export function curveNextEdge(curve: FanCurve, tempC: number): CurveNextEdge | null {
	if (!Number.isFinite(tempC)) return null
	const transitions = curveTransitions(curve)
	let current: CurveTransition | undefined
	for (const entry of transitions) {
		if (entry.atC > tempC) break
		current = entry
	}
	// Below the axis start the duty is already L0, not "unknown".
	const here = current?.duty ?? clamp(finite(curve.l0, 0), 0, DUTY_CEILING)
	const next = transitions.find((entry) => entry.atC > tempC && entry.duty !== here)
	return next ? { atC: next.atC, duty: next.duty } : null
}

interface Segment {
	lo: number
	hi: number
	base: number
	emergency: boolean
	bandIndex: number
}

interface Params {
	trim: number
	gain: number
	cap: number
	/** The width actually available to the proportional term. */
	activeTrim: number
	emerg: number
}

function skeletonEdges(curve: FanCurve): number[] {
	const raw = [curve.idle, curve.t1, curve.t2, curve.t3, curve.t4, curve.t5]
	const edges: number[] = []
	let previous = -Infinity
	for (const value of raw) {
		// A reversed or unreadable ladder must not draw a path that runs backwards.
		const next = Math.max(finite(value, previous === -Infinity ? 0 : previous), previous)
		edges.push(next)
		previous = next
	}
	return edges
}

/**
 * Exact bend points of one band, instead of sampling every whole degree.
 *
 * Within a band the delivered duty is piecewise linear in T: it ramps with
 * slope GAIN from centre - TRIM/GAIN to centre + TRIM/GAIN, and is flat outside
 * that span. Clamping to [25, CAP] adds two more bends, where base + w reaches
 * the floor or the ceiling. Emitting those five points (clipped to the band)
 * reproduces the controller exactly, and keeps the path short.
 */
function breakpoints(segment: Segment, curve: FanCurve, params: Params, domain: EnvelopeDomain): number[] {
	const lo = Math.max(segment.lo, domain.minC)
	const hi = Math.min(segment.hi, domain.maxC)
	if (!(hi >= lo)) return []
	const points = [lo, hi]
	if (!segment.emergency && params.gain > 0 && params.trim > 0) {
		const centerC = centerOf(curve, segment.base)
		const span = params.trim / params.gain
		points.push(centerC - span, centerC + span)
		points.push(centerC + (DUTY_FLOOR - segment.base) / params.gain)
		points.push(centerC + (params.cap - segment.base) / params.gain)
	}
	return [
		...new Set(
			points
				.filter((value) => Number.isFinite(value))
				.map((value) => clamp(value, lo, hi))
				.map((value) => round(value, 6))
		),
	].sort((a, b) => a - b)
}

function sampleAt(segment: Segment, tempC: number, curve: FanCurve, params: Params): CurveEnvelopeSample {
	const emergency = segment.emergency || tempC >= params.emerg
	const e = clamp(finite(curve.e, DUTY_CEILING), 0, DUTY_CEILING)
	const base = emergency ? e : segment.base
	const centerC = centerOf(curve, base)

	if (emergency) {
		// pfand writes E straight to the register here: trim=0, no CAP clamp,
		// and the envelope collapses to a single line.
		return {
			tempC,
			base,
			centerC,
			trim: 0,
			duty: base,
			lower: base,
			upper: base,
			emergency: true,
			bandIndex: 6,
		}
	}

	const clampedBase = clamp(base, DUTY_FLOOR, params.cap)
	const lower = clamp(clampedBase - params.activeTrim, DUTY_FLOOR, params.cap)
	const upper = clamp(clampedBase + params.activeTrim, DUTY_FLOOR, params.cap)
	const w = clamp((tempC - centerC) * params.gain, -params.activeTrim, params.activeTrim)
	const duty = clamp(Math.max(DUTY_FLOOR, Math.min(params.cap, clampedBase + w)), 0, DUTY_CEILING)
	return {
		tempC,
		base,
		centerC,
		trim: round(w),
		duty: round(duty),
		lower: round(lower),
		upper: round(upper),
		emergency: false,
		bandIndex: segment.bandIndex,
	}
}

/**
 * The full control surface over a temperature window.
 *
 * `domain` defaults to `safeCurveDomain(curve)`. plus-fan-view.ts passes
 * `curveAxis(curve)` explicitly so the overlay lands in exactly the same box
 * as `curvePath`; for valid curves the two domains are identical.
 *
 * Samples are ordered by temperature and duplicated at band edges: the two
 * samples at an edge carry different bases, which is what lets the SVG adapter
 * draw a vertical riser there without a second data structure.
 */
export function curveEnvelopeMath(curve: FanCurve, domainArg?: EnvelopeDomain): CurveEnvelopeMath {
	const fallback = safeCurveDomain(curve)
	const domain: EnvelopeDomain =
		domainArg &&
		Number.isFinite(domainArg.minC) &&
		Number.isFinite(domainArg.maxC) &&
		domainArg.maxC > domainArg.minC
			? domainArg
			: fallback
	const trim = param(curve.trim, 0, 0, MAX_TRIM)
	const gain = param(curve.gain, 0, 0, MAX_GAIN)
	const cap = param(curve.cap, DUTY_CEILING, DUTY_FLOOR, DUTY_CEILING)
	const edges = skeletonEdges(curve)
	const emerg = finite(curve.emerg, edges[5]! + 1)
	const params: Params = { trim, gain, cap, activeTrim: gain > 0 ? trim : 0, emerg }

	const duties = [curve.l0, curve.l1, curve.l2, curve.l3, curve.l4, curve.l5].map((value) =>
		clamp(finite(value, 0), 0, DUTY_CEILING)
	)

	// WantFor returns E above T5, so the terminal plateau starts at T5 -- not at
	// EMERG, which is the latch's release edge and sits inside that plateau.
	// When EMERG <= T5 (a curve the validator refuses) the skeleton is cut short
	// at EMERG so the two transitions cannot occupy the same x.
	const emergencyStart = emerg <= edges[5]! ? Math.min(emerg, domain.maxC) : edges[5]!
	const cut = emerg <= edges[5]! ? emergencyStart - 1 : Infinity

	const segments: Segment[] = duties.map((base, index) => ({
		lo: index === 0 ? domain.minC : edges[index - 1]!,
		hi: Math.min(index === 0 ? edges[0]! : edges[index]!, cut),
		base,
		emergency: false,
		bandIndex: index,
	}))
	segments.push({
		lo: emergencyStart,
		hi: domain.maxC,
		base: clamp(finite(curve.e, DUTY_CEILING), 0, DUTY_CEILING),
		emergency: true,
		bandIndex: 6,
	})

	const samples: CurveEnvelopeSample[] = []
	for (const segment of segments) {
		for (const tempC of breakpoints(segment, curve, params, domain)) {
			samples.push(sampleAt(segment, tempC, curve, params))
		}
	}
	if (samples.length === 0) {
		// A wholly unreadable curve still has to return a drawable, finite answer.
		samples.push(sampleAt(segments[segments.length - 1]!, domain.minC, curve, params))
	}

	const flat = params.activeTrim === 0 || samples.every((sample) => Math.abs(sample.upper - sample.lower) < 1e-9)
	return { domain, trim, gain, cap, samples, flat }
}
