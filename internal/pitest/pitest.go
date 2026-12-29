// Package pitest finds the Pi executable for tests that run a real one.
package pitest

import (
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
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
		t.Fatalf("find the pinned Pi Bolt: %v", err)
	}
	binary := filepath.Join(release, "pi")
	if installed(t, binary) {
		return binary
	}
	if installed(t, filepath.Dir(release)) {
		t.Fatalf("Pi Bolt %s is pinned but not installed; run `make pi`", filepath.Base(release))
	}
	t.Skip("Pi Bolt is not installed; run `make pi` to include the real-Pi tests")
	return ""
}

// installed reports whether path exists. Any other error fails the test, since
// a cache that cannot be read is not one that was never filled.
func installed(t testing.TB, path string) bool {
	t.Helper()
	_, err := os.Stat(path)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("look for Pi Bolt: %v", err)
	}
	return err == nil
}

// pinnedRelease is the directory the install script uses for its pinned version.
var pinnedRelease = sync.OnceValues(func() (string, error) {
	script, err := installScript()
	if err != nil {
		return "", err
	}
	// Go reuses a passing result until a file or variable the test itself read
	// changes, and does not see what the script reads. Read them here too, so
	// a new pin or cache location runs the tests again.
	if _, err := os.ReadFile(script); err != nil {
		return "", err
	}
	os.Getenv("XDG_CACHE_HOME")
	os.Getenv("HOME")
	out, err := exec.Command("sh", script, "--path").Output()
	if err != nil {
		return "", fmt.Errorf("%s --path: %w", script, err)
	}
	return strings.TrimSpace(string(out)), nil
})

// installScript finds the script from the test's working directory, which Go
// sets to the package's, because -trimpath removes source paths from the binary.
func installScript() (string, error) {
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.mod")); err == nil {
			return filepath.Join(dir, "scripts", "install-pi-bolt.sh"), nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", errors.New("the test is not running inside the module")
		}
		dir = parent
	}
}
