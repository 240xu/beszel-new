//go:build testing

package hub_test

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/henrygd/beszel/internal/hub"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// installTargetSeams points every target-mode path at a temp dir and replaces
// the pfan-mode runner. It also controls the mode file so buildProView sees a
// deterministic control plane. Tests must not touch the host's real mode.
func installTargetSeams(t *testing.T, mode string,
	run func(context.Context, ...string) ([]byte, error)) (string, func()) {
	t.Helper()
	dir := t.TempDir()
	modeFile := filepath.Join(dir, "mode")
	confFile := filepath.Join(dir, "target.conf")
	stateFile := filepath.Join(dir, "target.state")
	require.NoError(t, os.WriteFile(modeFile, []byte(mode+"\n"), 0o600))
	require.NoError(t, os.WriteFile(confFile, []byte(`{"target_c":45}`), 0o600))
	restore := hub.SetTargetModePaths(modeFile, confFile, stateFile, run)
	return stateFile, restore
}

// B-P1-6: /pro/mode must insist on confirm, exactly like every other write.
// The auth matrix covers the role side; this covers the body side plus the
// bad-mode and bad-target_c branches.
func TestProModeConfirmAndValidation(t *testing.T) {
	_, restore := installTargetSeams(t, "curve", func(context.Context, ...string) ([]byte, error) {
		return nil, nil
	})
	defer restore()

	for _, tc := range []struct {
		name string
		body map[string]any
		code int
	}{
		{"no confirm", map[string]any{"mode": "target", "target_c": 45}, http.StatusBadRequest},
		{"false confirm", map[string]any{"mode": "target", "target_c": 45, "confirm": false}, http.StatusBadRequest},
		{"bad mode", map[string]any{"mode": "auto", "confirm": true}, http.StatusBadRequest},
		{"target without target_c", map[string]any{"mode": "target", "confirm": true}, http.StatusBadRequest},
		{"target_c out of range", map[string]any{"mode": "target", "target_c": 42, "confirm": true}, http.StatusBadRequest},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h := newFanHarness(t)
			rec := h.do(t, "admin", http.MethodPost, "/api/plus/fan/pro/mode", tc.body)
			assert.Equal(t, tc.code, rec.Code, rec.Body.String())
			assert.Empty(t, h.rig.writes(), "an invalid mode request must not reach the device")
		})
	}
}

// B-P1-2: a failed pfan-mode run must not leak systemctl output into the
// response, and must clean target.state on the curve path even on failure.
func TestProModeFailureKeepsOutputOutOfTheBodyAndCleansState(t *testing.T) {
	const secret = "Job pfand-target.service/start failed with result 'timeout'"
	stateFile, restore := installTargetSeams(t, "curve", func(context.Context, ...string) ([]byte, error) {
		return []byte(secret), errors.New("exit status 1")
	})
	defer restore()
	require.NoError(t, os.WriteFile(stateFile, []byte(`{"mode":"target","at":1}`), 0o600))

	h := newFanHarness(t)
	rec := h.do(t, "admin", http.MethodPost, "/api/plus/fan/pro/mode",
		map[string]any{"mode": "curve", "confirm": true})
	require.Equal(t, http.StatusInternalServerError, rec.Code, rec.Body.String())
	assert.NotContains(t, rec.Body.String(), "pfand-target.service")
	assert.NotContains(t, rec.Body.String(), "timeout")
	assert.Equal(t, "target_switch_failed", faultCode(t, rec))
	_, err := os.Stat(stateFile)
	assert.True(t, os.IsNotExist(err), "a partly-executed switch must not leave a stale sample")
}

// B-P1-5: the legacy /target write used to splice systemctl output straight
// into the response body. Now both routes share one runner and one fixed
// message.
func TestTargetWriteFailureKeepsOutputOutOfTheBody(t *testing.T) {
	const secret = "Job pfan-schedule.timer/stop failed with result 'dependency'"
	_, restore := installTargetSeams(t, "curve", func(context.Context, ...string) ([]byte, error) {
		return []byte(secret), errors.New("exit status 1")
	})
	defer restore()

	h := newFanHarness(t)
	rec := h.do(t, "admin", http.MethodPost, "/api/plus/fan/target",
		map[string]any{"mode": "target", "target_c": 45, "confirm": true})
	require.Equal(t, http.StatusInternalServerError, rec.Code, rec.Body.String())
	for _, leak := range []string{"pfan-schedule.timer", "dependency", secret} {
		assert.False(t, strings.Contains(rec.Body.String(), leak),
			"systemctl output leaked into /target response")
	}
	assert.Equal(t, "target_switch_failed", faultCode(t, rec))
}

// B-P0-1 / lead contract: switching to target mode must disarm the hub's
// thermal floor, and /pro/state must never report it armed in target mode.
func TestProModeTargetDisarmsThermalFloor(t *testing.T) {
	_, restore := installTargetSeams(t, "curve", func(ctx context.Context, args ...string) ([]byte, error) {
		return nil, nil
	})
	defer restore()

	h := newFanHarness(t)
	// Arm a floor the way /mode manual does, then switch control planes.
	rec := h.do(t, "admin", http.MethodPost, "/api/plus/fan/mode",
		map[string]any{"mode": "manual", "confirm": true})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.True(t, h.guard.ThermalFloorArmed(), "precondition: a floor is armed")

	rec = h.do(t, "admin", http.MethodPost, "/api/plus/fan/pro/mode",
		map[string]any{"mode": "target", "target_c": 45, "confirm": true})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	assert.False(t, h.guard.ThermalFloorArmed(),
		"pfand-target is the sole writer in target mode; the floor must stand down")
	assert.Equal(t, false, decodeBody(t, rec)["thermal_floor_armed"])
}

// B-P1-4: the legacy /state is now a projection of the unified view. It must
// carry every old field name AND the two new ones, and pfand_active must come
// from the same systemd answer as /pro/state.
func TestLegacyStateDelegatesToTheUnifiedView(t *testing.T) {
	_, restore := installTargetSeams(t, "curve", func(context.Context, ...string) ([]byte, error) {
		return nil, nil
	})
	defer restore()

	h := newFanHarness(t)
	rec := h.do(t, "admin", http.MethodGet, "/api/plus/fan/state", nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	body := decodeBody(t, rec)
	for _, key := range []string{"pfand_active", "level_read", "level", "level_label",
		"pkg_temp_read", "pkg_temp_c", "regress_pending", "thermal_floor_armed",
		"health", "failsafe_reason", "breaker_open", "curve",
		"curve_active", "mode"} {
		assert.Contains(t, body, key, "legacy /state lost field %q", key)
	}
	assert.Equal(t, "curve", body["mode"])
}

// Lead's acceptance assertion: with the control-plane mode file saying
// "target", /pro/state must report thermal_floor_armed=false even if a floor
// had somehow been armed (e.g. a hub that started before the file was
// written). This is the read-side guarantee that there is only ONE writer.
func TestProStateNeverReportsAnArmedFloorInTargetMode(t *testing.T) {
	_, restore := installTargetSeams(t, "target", func(context.Context, ...string) ([]byte, error) {
		return nil, nil
	})
	defer restore()

	h := newFanHarness(t)
	// Arm one via the legacy manual mode, then read the Pro view directly.
	rec := h.do(t, "admin", http.MethodPost, "/api/plus/fan/mode",
		map[string]any{"mode": "manual", "confirm": true})
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	require.True(t, h.guard.ThermalFloorArmed(), "precondition: a floor is armed")

	rec = h.do(t, "admin", http.MethodGet, "/api/plus/fan/pro/state", nil)
	require.Equal(t, http.StatusOK, rec.Code, rec.Body.String())
	body := decodeBody(t, rec)
	assert.Equal(t, "target", body["mode"])
	assert.Equal(t, false, body["thermal_floor_armed"],
		"a Pro view must describe one controller, not a floor beside pfand-target")
	assert.False(t, h.guard.ThermalFloorArmed(),
		"the read itself must stand the stale floor down")
}
