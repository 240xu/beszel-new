package hub

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/henrygd/beszel/agent/plus"
	"github.com/pocketbase/pocketbase/core"
)

// Pro unified control plane.
//
// Upstream Beszel is read-only telemetry. The Pro layer adds a fan control
// plane, and a control plane is only trustworthy if it publishes ONE view of
// the machine. Before this file the panel read two endpoints:
//
//   /state   -> pfand_active, level, pkg_temp_c, a *configured* step curve
//   /target  -> mode, target_c, and a `live` sample written by pfand-target
//
// They disagreed in three ways that made the curve visibly wrong:
//
//  1. `target.state` outlived its daemon. pfan-mode stops pfand-target on the
//     way back to curve but used to leave the last sample on disk, so /target
//     happily returned mode=curve together with live.mode=target.
//  2. The curve drawing used WantFor (a static step function) as the operating
//     point. pfand actually delivers base + clamp((T-centre)*GAIN, ±TRIM),
//     with HYST/DWELL lag on top -- measured 30% skeleton vs 50% applied.
//  3. Two pollers could sample at different instants and show two temperatures.
//
// proView is the single authority. `duty_pct` is always the duty read back from
// the device; `skeleton_pct` / `delivered_pct` are *predictions* and are labelled
// as such. `live` is admitted only when the target daemon is both selected and
// running and its sample is fresh; otherwise it is nil.

const liveFreshAfter = 30 * time.Second

type proOwnership struct {
	Ladder bool `json:"ladder"`
	Target bool `json:"target"`
	Timer  bool `json:"timer"`
}

type proView struct {
	Mode    string `json:"mode"`
	TargetC int    `json:"target_c"`
	Targets []int  `json:"targets"`

	// The only truth about what the fan is doing right now. `null` (not an
	// omitted key) when unreadable: the wire contract is number|null and a
	// missing key would be indistinguishable from an older hub.
	DutyPct *int `json:"duty_pct"`
	TempC   *int `json:"temp_c"`

	// curve-mode predictions. Explicitly NOT the applied duty.
	// `any` (not a typed map) so a nil value serialises to `null` under
	// encoding/json/v2, which encodes a nil typed map as `{}`.
	Curve        any  `json:"curve"`
	CurveActive  bool `json:"curve_active"`
	SkeletonPct  *int `json:"skeleton_pct"`
	DeliveredPct *int `json:"delivered_pct"`

	// target-mode sample. `null` unless mode=target AND daemon active AND the
	// sample is fresh. `any` for the same json/v2 nil-map reason as Curve.
	Live      any      `json:"live"`
	Reachable *bool    `json:"reachable"`
	FloorC    *float64 `json:"floor_c"`

	// Always present so a client can distinguish "no sample" from a version
	// skew where the key itself is missing.
	LiveFresh bool `json:"live_fresh"`

	Ownership proOwnership `json:"ownership"`
	Health    string       `json:"health"`
	LevelRead bool         `json:"level_read"`
	TempRead  bool         `json:"pkg_temp_read"`

	// Back-compat mirrors of the two legacy endpoints.
	PfandActive       bool    `json:"pfand_active"`
	TargetActive      bool    `json:"target_active"`
	ProfileTimer      bool    `json:"profile_timer_active"`
	LadderActive      bool    `json:"ladder_active"`
	ThermalFloorArmed bool    `json:"thermal_floor_armed"`
	BreakerOpen       bool    `json:"breaker_open"`
	RegressPending    bool    `json:"regress_pending"`
	RegressAt         *string `json:"regress_at"`
	// FailsafeReason is the three-way reading fault the legacy /state already
	// published. It is an ADDITIVE field: older hubs omit it and the panel
	// derives the same value from level_read / pkg_temp_read.
	FailsafeReason string `json:"failsafe_reason"`
}

func intPtr(v int) *int           { return &v }
func boolPtr(v bool) *bool        { return &v }
func floatPtr(v float64) *float64 { return &v }

// wantFor delegates to the agent's canonical implementation. A second copy of
// the ladder logic here previously drifted on the gap between T5 and Emerg
// (WantFor returns E there), which made delivered_pct disagree with the
// frontend envelope by 30 points.
func wantFor(c *plus.Curve, t int) int { return plus.WantFor(c, t) }

func centerOf(c *plus.Curve, base int) int {
	switch base {
	case c.L0:
		return c.Idle
	case c.L1:
		return (c.Idle + c.T1) / 2
	case c.L2:
		return (c.T1 + c.T2) / 2
	case c.L3:
		return (c.T2 + c.T3) / 2
	case c.L4:
		return (c.T3 + c.T4) / 2
	case c.L5:
		return (c.T4 + c.T5) / 2
	}
	return c.Emerg
}

// centerForTemp returns the centre of the temperature band tempC falls in.
// It is keyed on TEMPERATURE, not on the duty value: plus.Curve.Validate does
// not require L0..L5 to be distinct, so a flat or repeated-duty curve makes a
// duty-keyed lookup (centerOf) ambiguous -- the first matching L wins and the
// trim is measured from the wrong centre. The bands here are the same ones
// plus.WantFor uses, in the same order.
//
// centerOf is kept for callers that only have a duty value in hand; deliveredFor
// no longer uses it.
func centerForTemp(c *plus.Curve, tempC int) int {
	switch {
	case tempC <= c.Idle:
		return c.Idle
	case tempC <= c.T1:
		return (c.Idle + c.T1) / 2
	case tempC <= c.T2:
		return (c.T1 + c.T2) / 2
	case tempC <= c.T3:
		return (c.T2 + c.T3) / 2
	case tempC <= c.T4:
		return (c.T3 + c.T4) / 2
	case tempC <= c.T5:
		return (c.T4 + c.T5) / 2
	}
	return c.Emerg
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

// deliveredFor is pfand's continuous law. It is a MODEL, not a read-back:
// HYST and DWELL mean the real fan can legitimately lag it for a while.
func deliveredFor(c *plus.Curve, tempC int) int {
	// wantFor already returns E both above the emergency edge AND in the
	// T5..EMERG fall-through gap. Decide by TEMPERATURE rather than by
	// "base == E && E > CAP": a curve written straight to disk (ReadCurve only
	// parses, never Validates) can have E <= CAP or E coinciding with an L,
	// which makes a duty-value comparison miss or misclassify the emergency
	// band. pfand writes E verbatim there, bypassing apply()'s CAP clamp.
	if tempC >= c.Emerg || (tempC > c.T5 && tempC < c.Emerg) {
		return c.E
	}
	base := wantFor(c, tempC)
	w := (tempC - centerForTemp(c, tempC)) * c.Gain
	w = clampInt(w, -c.Trim, c.Trim)
	return clampInt(base+w, 25, c.Cap)
}

// isLiveFresh reports whether a target-mode sample is young enough to be
// called current. A future timestamp (clock skew / bad units) is not fresh
// either. Kept separate from readLive so a stale sample can still be served
// with live_fresh=false: the panel shows the last reading with a "stale"
// qualifier rather than losing the numbers altogether.
func isLiveFresh(live map[string]any) bool {
	at, ok := live["at"].(float64)
	if !ok {
		return false
	}
	age := time.Since(time.Unix(int64(at), 0))
	return age >= 0 && age <= liveFreshAfter
}

// readLive gates a target-mode sample on the control plane, the daemon and the
// sample's own mode. Freshness is NOT a gate: an old sample is still evidence
// of the last reading, and live_fresh tells the panel to qualify it.
func readLive(mode string, targetActive bool, path string) map[string]any {
	if mode != "target" || !targetActive {
		return nil
	}
	b, err := os.ReadFile(path)
	if err != nil {
		return nil
	}
	var live map[string]any
	if json.Unmarshal(b, &live) != nil {
		return nil
	}
	// A sample from a previous run must never be mistaken for the running
	// controller's own. live.mode must be present AND equal to "target".
	m, ok := live["mode"].(string)
	if !ok || m != "target" {
		return nil
	}
	return live
}

// liveAny keeps a nil map out of an `any` field: a typed nil map boxed into an
// interface is non-nil, and json/v2 would encode it as `{}` instead of `null`.
func liveAny(m map[string]any) any {
	if m == nil {
		return nil
	}
	return m
}

func isLiveFreshFromAny(v any) bool {
	m, ok := v.(map[string]any)
	return ok && isLiveFresh(m)
}

func (fc *fanRoutes) buildProView() proView {
	mode := readTargetMode()
	ladder := systemdActive("pfand.service")
	target := systemdActive("pfand-target.service")
	timer := systemdActive("pfan-schedule.timer")
	live := liveAny(readLive(mode, target, targetStateFile))

	// The two readings are taken first, then the guard's own fields are read
	// ONCE under a single lock (B-P1-1): a response whose floor flag, regress
	// deadline and breaker state came from three different instants is not one
	// view of the machine.
	level, levelErr := fc.deps.GetLevel()
	temp, tempErr := fc.deps.ReadTempC()
	floorOn, regressAt, health := fc.guard.Snapshot(levelErr == nil, tempErr == nil)

	// A target-mode controller owns the fan outright. If a mode switch raced
	// past the guard (or the hub started before the mode file was written),
	// stand the floor down here and never publish it as armed in target mode.
	// ArmThermalFloor itself also refuses the arm, but this is the read-side
	// guarantee: a Pro view must describe one controller, not two.
	if mode == "target" && floorOn {
		fc.guard.DisarmThermalFloor()
		floorOn = false
	}

	// A deadline appears only when one exists. A countdown to nothing teaches
	// an operator to wait out a regress that a lost pending no longer owns.
	v := proView{
		Mode:              mode,
		TargetC:           readTargetC(),
		Targets:           append([]int(nil), targetChoices...),
		Ownership:         proOwnership{Ladder: ladder, Target: target, Timer: timer},
		PfandActive:       ladder,
		TargetActive:      target,
		ProfileTimer:      timer,
		LadderActive:      ladder,
		ThermalFloorArmed: floorOn,
		RegressPending:    !regressAt.IsZero(),
		Live:              live,
		LevelRead:         levelErr == nil,
		TempRead:          tempErr == nil,
		FailsafeReason:    failsafeReason(levelErr, tempErr),
		BreakerOpen:       health.BreakerOpen,
	}
	if !regressAt.IsZero() {
		s := regressAt.UTC().Format(time.RFC3339)
		v.RegressAt = &s
	}

	if levelErr == nil {
		v.DutyPct = intPtr(level)
	}
	if tempErr == nil {
		v.TempC = intPtr(temp)
	}

	switch {
	case health.Failsafe:
		v.Health = "failsafe"
	case !health.LevelReadable || !health.TempReadable:
		v.Health = "stale"
	default:
		v.Health = "ok"
	}

	v.LiveFresh = live != nil && isLiveFreshFromAny(live)
	if lm, ok := v.Live.(map[string]any); ok {
		if r, ok := lm["reachable"].(bool); ok {
			v.Reachable = boolPtr(r)
		}
		if f, ok := lm["floor_c"].(float64); ok {
			v.FloorC = floatPtr(f)
		}
	}

	c, cerr := fc.deps.ReadCurve()
	if cerr == nil && c != nil {
		v.Curve = curveToWire(c)
		v.CurveActive = mode == "curve" && ladder
		if tempErr == nil {
			// Predictions exist in both modes: in target mode they describe what
			// the *inactive* ladder would have asked for, which is useful context
			// but must never be presented as the running control law.
			v.SkeletonPct = intPtr(wantFor(c, temp))
			v.DeliveredPct = intPtr(deliveredFor(c, temp))
		}
	}
	// v.Curve stays nil -> `null` (not `{}`) when no curve is on record.
	return v
}

func (fc *fanRoutes) proState(e *core.RequestEvent) error {
	return e.JSON(http.StatusOK, fc.buildProView())
}

func (fc *fanRoutes) proMode(e *core.RequestEvent) error {
	var req struct {
		Mode    string `json:"mode"`
		TargetC *int   `json:"target_c"`
		Confirm bool   `json:"confirm"`
	}
	if err := decodeBody(e, &req); err != nil {
		return err
	}
	if !req.Confirm {
		return confirmRequired(e)
	}
	if req.Mode != "curve" && req.Mode != "target" {
		return coded(e, http.StatusBadRequest, "mode must be curve or target", "target_bad_mode")
	}
	if req.Mode == "target" {
		if req.TargetC == nil || !validTargetC(*req.TargetC) {
			return coded(e, http.StatusBadRequest, "target_c must be one of 35, 45, 50", "target_bad_value")
		}
	}
	args := []string{req.Mode}
	if req.Mode == "target" {
		args = append(args, strconv.Itoa(*req.TargetC))
	}
	ctx, cancel := targetModeContext(e)
	defer cancel()
	out, err := runTargetMode(ctx, args...)
	// pfan-mode clears target.state on the way to curve; clear it here too so a
	// stale sample can never be served even if the script is an older copy.
	// Do it on BOTH paths: a script that failed partway through may already
	// have stopped the daemon and rewritten the mode file, leaving a sample
	// that no longer belongs to the running controller.
	if req.Mode == "curve" {
		_ = os.Remove(targetStateFile)
	}
	if err != nil {
		// systemctl output names units and job ids; keep it in the log, never
		// in the response body (same rule as the ladder mode route).
		slog.Warn("fan mode switch failed", "mode", req.Mode, "actor", actor(e),
			"err", err, "out", strings.TrimSpace(string(out)))
		return coded(e, http.StatusInternalServerError,
			"could not switch fan mode", "target_switch_failed")
	}
	// Keep the guard's thermal floor in step with the control plane. In target
	// mode pfand-target is the sole writer; in curve mode the floor takes over
	// only while pfand is down (see syncThermalFloor).
	fc.syncThermalFloor(req.Mode)
	return fc.proState(e)
}

// syncThermalFloor is the one place a mode switch updates the guard's floor.
// Target mode always disarms: pfand-target is invisible to PfandUp's /proc
// scan, so a floor left armed would write the emergency duty every 30s beside
// a live controller (B-P0-1). Curve mode re-arms only when pfand is genuinely
// down, using the same rule as startup.
func (fc *fanRoutes) syncThermalFloor(mode string) {
	if mode == "target" {
		fc.guard.DisarmThermalFloor()
		return
	}
	if !fc.deps.PfandUp() {
		fc.guard.ArmThermalFloor()
	} else {
		fc.guard.DisarmThermalFloor()
	}
}
