package agentrun

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// Pi appends a line at a time, so a read that races an append can end partway
// through one. Half a line is not an entry.
func TestReadHistoryReturnsOnlyWholeLines(t *testing.T) {
	path := filepath.Join(t.TempDir(), "session.jsonl")

	got, err := readHistory(path, 0)
	require.NoError(t, err)
	assert.Equal(t, "", got, "no file yet is nothing, not a failure")

	require.NoError(t, os.WriteFile(path, []byte(`{"a":1}`+"\n"+`{"b":`), 0o600))
	got, err = readHistory(path, 0)
	require.NoError(t, err)
	assert.Equal(t, `{"a":1}`+"\n", got)

	require.NoError(t, os.WriteFile(path, []byte(`{"only":"a fragment"`), 0o600))
	got, err = readHistory(path, 0)
	require.NoError(t, err)
	assert.Equal(t, "", got)
}

func TestHistoryBoundaries(t *testing.T) {
	for _, tc := range []struct {
		name, input, want string
		oversized         bool
	}{
		{"below", "one\npart", "one\n", false},
		{"exact", "1234567\n", "1234567\n", false},
		{"over", "12345678\n", "", true},
		{"unterminated", "123456789", "", true},
		{"unfinished after whole line", "a\n1234567", "", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := readWholeLines(strings.NewReader(tc.input), 8)
			if tc.oversized {
				require.Error(t, err)
			} else {
				require.NoError(t, err)
			}
			assert.Equal(t, tc.want, got)
		})
	}
	reader := strings.NewReader(strings.Repeat("x", 1000))
	_, err := readWholeLines(reader, 8)
	require.Error(t, err)
	assert.Equal(t, 991, reader.Len(), "only the budget and one overflow byte are read")
}

// A prompt still being admitted can write after its session has ended.
func TestALateWriteDoesNotBringAReleasedSessionBack(t *testing.T) {
	process := &LocalProcess{Dir: filepath.Join(t.TempDir(), "session")}
	require.NoError(t, os.Mkdir(process.Dir, 0o700))
	require.NoError(t, process.WriteFile("selection.json", []byte("[]")))
	require.NoError(t, process.Release())
	require.Error(t, process.WriteFile("selection.json", []byte("private")))
	assert.NoDirExists(t, process.Dir)
}

func TestNewLocalNeedsAUsableRoot(t *testing.T) {
	file := filepath.Join(t.TempDir(), "file")
	require.NoError(t, os.WriteFile(file, nil, 0o600))
	_, err := NewLocal("pi", filepath.Join(file, "root"))
	require.Error(t, err)

	root := filepath.Join(t.TempDir(), "agent")
	_, err = NewLocal("pi", root)
	require.NoError(t, err)
	entries, err := os.ReadDir(root)
	require.NoError(t, err)
	assert.Empty(t, entries)
}
