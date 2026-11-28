//go:build testing

package fanapi

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// B-P0-1: in target mode pfand-target owns the fan. PfandUp only scans /proc
// for the "pfand" curve daemon, so from the guard's old point of view target
// mode looks like "nobody is watching the fan" and it arms a thermal floor.
// That floor writes the emergency duty every 30s BESIDE pfand-target: two
// independent writers on one device. These pin that target mode can neither
// arm the floor nor keep one, and that no tick ever reaches SetLevel.

func targetModeFixture(t *testing.T, mode string) *fixture {
	f := newFixture(t)
	f.temp = 85 // past EMERG=80, the condition that makes the floor write
	f.g.d.TargetMode = func() string { return mode }
	return f
}

func TestTargetModeRefusesToArmTheThermalFloor(t *testing.T) {
	f := targetModeFixture(t, "target")
	f.g.ArmThermalFloor()
	assert.False(t, f.g.ThermalFloorArmed(),
		"target mode has its own controller; the floor must never become a second writer")
	assert.Empty(t, f.waits, "no floor timer may be scheduled in target mode")
}

func TestTargetModeFloorTickWritesNothing(t *testing.T) {
	f := targetModeFixture(t, "target")
	f.g.ArmThermalFloor()
	before := len(f.writeCalls)
	// Even if a floor was armed before the mode switch, a tick in target mode
	// must stand down without touching the device.
	f.g.floorTick()
	assert.Len(t, f.writeCalls, before,
		"a target-mode tick must not write the emergency duty: pfand-target owns the fan")
	assert.False(t, f.g.ThermalFloorArmed(), "the tick must disarm the floor")
	assert.Empty(t, f.waits, "the tick must not re-arm its timer")
}

func TestArmedFloorIsDisarmedWhenModeSwitchesToTarget(t *testing.T) {
	f := targetModeFixture(t, "curve")
	f.g.ArmThermalFloor()
	require.True(t, f.g.ThermalFloorArmed(), "precondition: curve mode armed a floor")
	// A hot package would otherwise make the very next tick write E=100.
	f.g.d.TargetMode = func() string { return "target" }
	before := len(f.writeCalls)
	f.g.floorTick()
	assert.Len(t, f.writeCalls, before, "the handover must not produce an emergency write")
	assert.False(t, f.g.ThermalFloorArmed(), "the handover must stand the floor down")
}

func TestArmThermalFloorStandsDownAnAlreadyArmedFloorInTargetMode(t *testing.T) {
	f := targetModeFixture(t, "curve")
	f.g.ArmThermalFloor()
	require.True(t, f.g.ThermalFloorArmed(), "precondition: floor armed")
	f.g.d.TargetMode = func() string { return "target" }
	// A caller that re-arms on every poll (startup, /mode) must not revive it.
	f.g.ArmThermalFloor()
	assert.False(t, f.g.ThermalFloorArmed(), "re-arming in target mode must stand the floor down")
}

func TestTargetModeDoesNotStopACurveModeArm(t *testing.T) {
	f := targetModeFixture(t, "curve")
	f.g.ArmThermalFloor()
	assert.True(t, f.g.ThermalFloorArmed(),
		"curve mode with no daemon must still watch the fan")
	assert.NotEmpty(t, f.waits)
}

func TestTargetModeRefusesAManualLevel(t *testing.T) {
	f := targetModeFixture(t, "target")
	f.temp = 46
	_, err := f.g.SetManualLevel(70, confirmed)
	require.Error(t, err, "a manual duty under pfand-target would be a second writer")
	assert.ErrorContains(t, err, "pfand owns the fan")
	assert.Empty(t, f.writeCalls, "no duty may be programmed in target mode")
}

// Snapshot (B-P1-1) reads floor, regress and health under one lock. Pin the
// three fields together so buildProView cannot regress to three separate reads.
func TestSnapshotReturnsOneConsistentGuardView(t *testing.T) {
	f := newFixture(t)
	f.g.ArmThermalFloor()
	f.temp = 85
	f.g.floorTick() // holds the emergency duty -> Failsafe
	f.temp = 46     // below EMERG, so a manual level is admitted

	_, err := f.g.SetManualLevel(70, confirmed)
	require.NoError(t, err)

	floorOn, regressAt, health := f.g.Snapshot(true, false)
	assert.True(t, floorOn)
	assert.False(t, regressAt.IsZero())
	assert.True(t, health.Failsafe)
	assert.True(t, health.LevelReadable, "level flag was passed true")
	assert.False(t, health.TempReadable, "temp flag was passed false")
}
