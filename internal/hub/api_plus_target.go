package hub

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/pocketbase/pocketbase/core"
)

// Dynamic fan tuning is a second, mutually exclusive controller. The ladder
// daemon (pfand) drives a fixed temperature->duty step curve; the dynamic
// daemon drives a load-feedforward + integral loop toward one of three
// requested dissipation temperatures (35 / 45 / 50 C). Only one may own
// /dev/pfanctl at a time; pfan-mode enforces that by stopping the other daemon
// (and its daily profile timer) before starting one.
//
// These routes are deliberately thin: they read the files the daemons publish
// and shell out to pfan-mode, the single place that knows the mutual-exclusion
// rules. Duplicating that in Go would leave two places to forget that the
// profile timer must be stopped in dynamic mode.

var (
	// These are variables rather than constants so a route test can point them
	// at a temporary fixture without switching this host's real control plane.
	// Production never reassigns them.
	targetModeFile  = "/var/lib/pfanel/mode"
	targetConfFile  = "/etc/pfan/target.conf"
	targetStateFile = "/var/lib/pfanel/target.state"
	targetModeBin   = "/usr/local/bin/pfan-mode"

	// A pfan-mode switch talks to systemctl/D-Bus, which can wedge during
	// resume. An unbounded CombinedOutput would leave a request goroutine
	// stuck on a fan route forever, so both mode routes bound it.
	targetModeTimeout = 15 * time.Second
	// Each /pro/state probes three units. Bound each probe rather than let a
	// single wedged D-Bus call hold the whole state read open.
	systemdActiveTimeout = 5 * time.Second

	// runTargetMode is the ONE place either mode route shells out to
	// pfan-mode. A variable, so a route test can replace the script instead
	// of actually switching the host's control plane.
	runTargetMode = func(ctx context.Context, args ...string) ([]byte, error) {
		return exec.CommandContext(ctx, targetModeBin, args...).CombinedOutput()
	}
)

var targetChoices = []int{35, 45, 50}

type targetView struct {
	Mode         string         `json:"mode"`
	TargetC      int            `json:"target_c"`
	Targets      []int          `json:"targets"`
	Live         map[string]any `json:"live,omitempty"`
	LadderActive bool           `json:"ladder_active"`
	TargetActive bool           `json:"target_active"`
	ProfileTimer bool           `json:"profile_timer_active"`
}

func validTargetC(c int) bool {
	for _, v := range targetChoices {
		if v == c {
			return true
		}
	}
	return false
}

func readTargetMode() string {
	b, err := os.ReadFile(targetModeFile)
	if err != nil {
		return "curve"
	}
	m := strings.TrimSpace(string(b))
	if m == "target" || m == "curve" {
		return m
	}
	return "curve"
}

func readTargetC() int {
	b, err := os.ReadFile(targetConfFile)
	if err != nil {
		return 45
	}
	var d struct {
		TargetC int `json:"target_c"`
	}
	if json.Unmarshal(b, &d) != nil || !validTargetC(d.TargetC) {
		return 45
	}
	return d.TargetC
}

func systemdActive(unit string) bool {
	ctx, cancel := context.WithTimeout(context.Background(), systemdActiveTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "systemctl", "is-active", unit).Output()
	if ctx.Err() != nil {
		return false
	}
	return err == nil && strings.TrimSpace(string(out)) == "active"
}

// targetModeContext bounds a pfan-mode switch by the request's lifetime AND
// by targetModeTimeout, whichever ends first.
func targetModeContext(e *core.RequestEvent) (context.Context, context.CancelFunc) {
	base := context.Background()
	if e != nil && e.Request != nil {
		base = e.Request.Context()
	}
	return context.WithTimeout(base, targetModeTimeout)
}

// targetState is a compatibility projection of the Pro unified view. It used
// to read target.state unconditionally, which served a stale live block after
// the daemon was stopped -- the exact contradiction /pro/state fixes.
func (fc *fanRoutes) targetState(e *core.RequestEvent) error {
	v := fc.buildProView()
	live, _ := v.Live.(map[string]any)
	return e.JSON(http.StatusOK, targetView{
		Mode:         v.Mode,
		TargetC:      v.TargetC,
		Targets:      v.Targets,
		Live:         live,
		LadderActive: v.LadderActive,
		TargetActive: v.TargetActive,
		ProfileTimer: v.ProfileTimer,
	})
}

func (fc *fanRoutes) targetWrite(e *core.RequestEvent) error {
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
		if req.TargetC == nil {
			return coded(e, http.StatusBadRequest, "target_c is required for target mode", "target_bad_value")
		}
		if !validTargetC(*req.TargetC) {
			return coded(e, http.StatusBadRequest,
				fmt.Sprintf("target_c must be one of 35, 45, 50 (got %d)", *req.TargetC),
				"target_bad_value")
		}
	}

	args := []string{req.Mode}
	if req.Mode == "target" {
		args = append(args, fmt.Sprintf("%d", *req.TargetC))
	}
	ctx, cancel := targetModeContext(e)
	defer cancel()
	out, err := runTargetMode(ctx, args...)
	if err != nil {
		// systemctl output names units and job ids; keep it in the log, never
		// in the response body (same rule as the Pro mode route and /mode).
		slog.Warn("fan mode switch failed", "mode", req.Mode, "actor", actor(e),
			"err", err, "out", strings.TrimSpace(string(out)))
		return coded(e, http.StatusInternalServerError,
			"could not switch fan mode", "target_switch_failed")
	}
	// A mode switch performed through the legacy route must not leave the
	// hub's thermal floor writing beside pfand-target either.
	fc.syncThermalFloor(req.Mode)
	return fc.targetState(e)
}
