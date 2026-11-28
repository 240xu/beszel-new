package hub

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/henrygd/beszel/agent/plus"
	"github.com/henrygd/beszel/internal/fanapi"
)

func testCurve() *plus.Curve {
	return &plus.Curve{
		Idle: 30, L0: 25, T1: 70, L1: 30, T2: 73, L2: 30,
		T3: 75, L3: 30, T4: 76, L4: 30, T5: 77, L5: 30,
		Emerg: 78, E: 100, EmergRel: 72, Cap: 70,
		Trim: 25, Gain: 2, Hyst: 3, Dwell: 40, Dead: 4, IV: 10,
	}
}

// P0-3 regression: in emergency pfand writes E verbatim, bypassing the CAP
// clamp. The unified view must agree with the frontend envelope model.
func TestDeliveredForEmergencyBypassesCap(t *testing.T) {
	c := &plus.Curve{
		Idle: 45, L0: 25, T1: 55, L1: 30, T2: 65, L2: 40, T3: 72, L3: 50,
		T4: 80, L4: 60, T5: 88, L5: 70, Emerg: 95, E: 100, EmergRel: 90,
		Cap: 70, Trim: 6, Gain: 1, Hyst: 2, Dwell: 5, Dead: 3, IV: 10,
	}
	// 89..94 is the T5<-->Emerg gap where WantFor falls through to E;
	// 96 and 100 are at/above Emerg. All must report E=100, not CAP=70.
	for _, tempC := range []int{89, 92, 94, 96, 100} {
		if got := deliveredFor(c, tempC); got != 100 {
			t.Errorf("T=%d: deliveredFor = %d, want E=100 (CAP bypass)", tempC, got)
		}
	}
	// Below T5 the ordinary CAP clamp still applies.
	for _, tempC := range []int{50, 70, 85} {
		if got := deliveredFor(c, tempC); got > 70 {
			t.Errorf("T=%d: deliveredFor = %d, must stay within CAP=70", tempC, got)
		}
	}
}

func TestWantForMatchesPlusCurve(t *testing.T) {
	c := testCurve()
	for tempC := 0; tempC <= 110; tempC++ {
		if got, want := wantFor(c, tempC), plus.WantFor(c, tempC); got != want {
			t.Fatalf("T=%d: wantFor = %d, plus.WantFor = %d", tempC, got, want)
		}
	}
}

func TestReadLiveGating(t *testing.T) {
	path := filepath.Join(t.TempDir(), "target.state")

	write := func(v map[string]any) {
		b, _ := json.Marshal(v)
		if err := os.WriteFile(path, b, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	fresh := map[string]any{"mode": "target", "at": float64(time.Now().Unix())}

	cases := []struct {
		name   string
		mode   string
		active bool
		live   map[string]any
		want   bool
		fresh  bool
	}{
		{"curve mode", "curve", true, fresh, false, false},
		{"daemon down", "target", false, fresh, false, false},
		// A sample whose `at` is missing or out of the two-sided window is
		// STILL served (so the panel can show the last reading with a stale
		// qualifier); only live_fresh says it is not current.
		{"missing at", "target", true, map[string]any{"mode": "target"}, true, false},
		{"stale", "target", true, map[string]any{"mode": "target", "at": float64(time.Now().Add(-time.Hour).Unix())}, true, false},
		{"future timestamp", "target", true, map[string]any{"mode": "target", "at": float64(time.Now().Add(time.Hour).Unix())}, true, false},
		{"missing live mode", "target", true, map[string]any{"at": float64(time.Now().Unix())}, false, false},
		{"live mode curve", "target", true, map[string]any{"mode": "curve", "at": float64(time.Now().Unix())}, false, false},
		{"valid", "target", true, fresh, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.live == nil {
				_ = os.Remove(path)
			} else {
				write(tc.live)
			}
			got := readLive(tc.mode, tc.active, path)
			if (got != nil) != tc.want {
				t.Errorf("readLive(%s, %v) = %v, want present=%v", tc.mode, tc.active, got, tc.want)
			}
			if fresh := isLiveFreshFromAny(liveAny(got)); fresh != tc.fresh {
				t.Errorf("isLiveFresh(%s) = %v, want %v", tc.name, fresh, tc.fresh)
			}
		})
	}
}

// A nil live sample must not be boxed into a non-nil interface: json/v2 would
// otherwise encode it as `{}` instead of the contracted `null`.
func TestLiveAnyEncodesNilAsNull(t *testing.T) {
	b, err := json.Marshal(map[string]any{"live": liveAny(nil)})
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"live":null}` {
		t.Errorf("nil live encoded as %s, want null", b)
	}
}

// B-P0-3: plus.Curve.Validate does not require L0..L5 to be distinct, so a
// duty-keyed centre lookup (centerOf) is ambiguous on a legal flat curve.
// deliveredFor must choose the centre by TEMPERATURE BAND, exactly as
// plus.WantFor chooses the base duty.
func TestDeliveredForUsesTemperatureBandCentreWhenLevelsRepeat(t *testing.T) {
	c := testCurve()
	// L0 == L1: a duty-keyed lookup would hit "case c.L0" first and measure
	// the trim from Idle (40) everywhere. The L1 band must use (Idle+T1)/2.
	c.L0, c.L1 = 30, 30
	c.Idle, c.T1, c.T2 = 40, 60, 70
	c.Trim, c.Gain, c.Cap = 20, 1, 70
	tempC := 55                       // inside the L1 band: (Idle, T1]
	bandCentre := (c.Idle + c.T1) / 2 // 50
	wrongCentre := c.Idle             // 40, what centerOf(30) would return

	// Mirror deliveredFor exactly, once with each candidate centre.
	delivered := func(centre int) int {
		w := clampInt((tempC-centre)*c.Gain, -c.Trim, c.Trim)
		return clampInt(30+w, 25, c.Cap)
	}
	got := deliveredFor(c, tempC)
	wantFromBand, wrongDuty := delivered(bandCentre), delivered(wrongCentre)
	if wantFromBand == wrongDuty {
		t.Fatal("test fixture does not discriminate the two centres")
	}
	if got != wantFromBand {
		t.Fatalf("L0==L1, T=%d: deliveredFor = %d, want %d (band centre %d, not %d which gives %d)",
			tempC, got, wantFromBand, bandCentre, wrongCentre, wrongDuty)
	}
	// Explicitly pin the value: a duty-keyed centre would deliver 45 here.
	if got != 35 {
		t.Errorf("band centre delivered %d, want 35 (duty-keyed would give %d)", got, wrongDuty)
	}
}

// B-P1-3: the emergency band is decided by temperature, not by comparing the
// base duty against E/CAP. A curve written straight to disk is only parsed,
// never Validated, so E <= CAP or E equal to an L is a reachable config.
func TestDeliveredForEmergencyByTemperatureNotDuty(t *testing.T) {
	for _, tc := range []struct {
		name string
		e    int
		cap  int
	}{
		{"E <= CAP", 60, 70},
		{"E equals an L", 30, 70},
		{"normal E > CAP", 100, 70},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := testCurve()
			c.E, c.Cap = tc.e, tc.cap
			// T5..EMERG fall-through AND at/above EMERG must both deliver E
			// verbatim (no trim, no CAP clamp), independent of E's relation to
			// CAP or to any L value.
			for _, tempC := range []int{c.T5 + 1, c.Emerg, c.Emerg + 10} {
				if got := deliveredFor(c, tempC); got != c.E {
					t.Errorf("T=%d: deliveredFor = %d, want E=%d", tempC, got, c.E)
				}
			}
			// Below T5 the ordinary CAP clamp still governs.
			if got := deliveredFor(c, 50); got > c.Cap {
				t.Errorf("below T5 delivered %d, must stay within CAP=%d", got, c.Cap)
			}
		})
	}
}

// A minimal Deps whose reads are all faked, so buildProView can be exercised
// without this machine's device or daemons. systemdActive/readTargetMode read
// the host, so those are pointed at temporary fixtures by the caller.
func proTestDeps(c *plus.Curve, levelErr, tempErr error) (fanapi.Deps, *[]int) {
	set := []int{}
	level := 50
	d := fanapi.Deps{
		Now:       time.Now,
		ReadTempC: func() (int, error) { return 46, tempErr },
		GetLevel:  func() (int, error) { return level, levelErr },
		PfandUp:   func() bool { return false },
		SetLevel: func(l int) error {
			set = append(set, l)
			level = l // the guard proves its write with a read-back
			return nil
		},
		ReadCurve:       func() (*plus.Curve, error) { return c, nil },
		ResolveDutySet:  func() (plus.DutySet, error) { return plus.DutySetFrom([]int{25, 30, 40, 50, 60, 70, 100}), nil },
		ReadCurveBytes:  func() ([]byte, error) { return []byte{}, nil },
		WriteCurveBytes: func([]byte) error { return nil },
		Audit:           func(fanapi.Event) {},
	}
	return d, &set
}

// B-P0-2 / B-P1-1: regress_at must be a real RFC3339 deadline from the SAME
// single-lock snapshot that produces regress_pending and the health fields,
// and failsafe_reason must be published by the backend as the truth source.
func TestBuildProViewRegressAtAndFailsafeReason(t *testing.T) {
	c := testCurve()
	deps, _ := proTestDeps(c, nil, nil)
	g := fanapi.New(deps)
	fc := &fanRoutes{deps: deps, guard: g}

	// No pending regress: regress_at is null and regress_pending false.
	v := fc.buildProView()
	if v.RegressAt != nil || v.RegressPending {
		t.Fatalf("no pending regress, got at=%v pending=%v", v.RegressAt, v.RegressPending)
	}
	if v.FailsafeReason != "" {
		t.Errorf("readable sensors: failsafe_reason = %q, want empty", v.FailsafeReason)
	}
	if v.Health != "ok" {
		t.Errorf("health = %q, want ok", v.Health)
	}

	// A confirmed manual level schedules a regress; every published field must
	// come from one consistent snapshot.
	res, err := g.SetManualLevel(70, fanapi.Request{Confirm: true, Actor: "tester"})
	if err != nil {
		t.Fatalf("SetManualLevel: %v", err)
	}
	v = fc.buildProView()
	if v.RegressAt == nil {
		t.Fatal("pending regress but regress_at is null (the B-P0-2 bug)")
	}
	at, err := time.Parse(time.RFC3339, *v.RegressAt)
	if err != nil {
		t.Fatalf("regress_at %q is not RFC3339: %v", *v.RegressAt, err)
	}
	if !v.RegressPending {
		t.Error("regress_pending must be true when regress_at is set")
	}
	if !at.Equal(res.RegressAt.UTC().Truncate(time.Second)) {
		t.Errorf("regress_at %s does not match the guard's deadline %s", at, res.RegressAt)
	}

	// The same view must project into JSON with the contracted field names.
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var wire map[string]any
	if err := json.Unmarshal(b, &wire); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"mode", "regress_at", "regress_pending", "failsafe_reason",
		"curve_active", "thermal_floor_armed", "breaker_open"} {
		if _, ok := wire[key]; !ok {
			t.Errorf("proView JSON is missing contracted field %q", key)
		}
	}
}

// B-P0-2: failsafe_reason is derived from the two read results by the backend,
// so the panel does not have to guess which reading failed.
func TestBuildProViewFailsafeReasonThreeWay(t *testing.T) {
	c := testCurve()
	boom := errors.New("device gone")
	for _, tc := range []struct {
		name string
		lerr error
		terr error
		want string
	}{
		{"ok", nil, nil, ""},
		{"level only", boom, nil, "level_unreadable"},
		{"temp only", nil, boom, "temperature_unreadable"},
		{"both", boom, boom, "level_and_temperature_unreadable"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			deps, _ := proTestDeps(c, tc.lerr, tc.terr)
			fc := &fanRoutes{deps: deps, guard: fanapi.New(deps)}
			v := fc.buildProView()
			if v.FailsafeReason != tc.want {
				t.Errorf("failsafe_reason = %q, want %q", v.FailsafeReason, tc.want)
			}
		})
	}
}
