// Package pitest finds the Pi executable for tests that run a real one.
package pitest

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
)

// Binary returns the Pi Bolt release this checkout pins, installed by `make
// pi`, or PI_BIN when that is set. It ignores any other `pi` on PATH, because
// passing on a version the image does not ship proves little.
//
// The test is skipped on a machine that has never run `make pi`. A machine
// that has, but not since the pin changed, fails instead: a skip there would
// quietly drop the coverage a pin change needs most.
func Binary(t testing.TB) string {
	t.Helper()
	if override := os.Getenv("PI_BIN"); override != "" {
		path, err := exec.LookPath(override)
		if err != nil {
			t.Fatalf("PI_BIN: %v", err)
		}
		return path
	}
	release, err := pinnedRelease()
	if err != nil {
		t.Fatal(err)
	}
	binary := filepath.Join(release, "pi")
	if _, err := os.Stat(binary); err == nil {
		return binary
	}
	if _, err := os.Stat(filepath.Dir(release)); err == nil {
		t.Fatalf("Pi Bolt %s is pinned but not installed; run `make pi`", filepath.Base(release))
	}
	t.Skip("Pi Bolt is not installed; run `make pi` to include the real-Pi tests")
	return ""
}

// pinnedRelease is the directory the install script uses for its pinned version.
var pinnedRelease = sync.OnceValues(func() (string, error) {
	_, source, _, _ := runtime.Caller(0)
	script := filepath.Join(filepath.Dir(source), "..", "..", "scripts", "install-pi-bolt.sh")
	out, err := exec.Command("sh", script, "--path").Output()
	if err != nil {
		return "", fmt.Errorf("find the pinned Pi Bolt: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
})
