package agent

import (
	"context"
	"path/filepath"
	"testing"

	"github.com/momja/Jigsmith/internal/agentrun"
)

// scratchProcess gives a hand-built session its files without running Pi.
type scratchProcess struct{ *agentrun.LocalProcess }

func (scratchProcess) Kill() {}

func newScratchProcess(t *testing.T) scratchProcess {
	t.Helper()
	return scratchProcess{&agentrun.LocalProcess{Dir: t.TempDir()}}
}

// scratchDir is where a session running on this machine keeps its files.
func scratchDir(s *Session) string {
	if p, ok := s.process.(scratchProcess); ok {
		return p.Dir
	}
	return s.process.(*agentrun.LocalProcess).Dir
}

func historyPath(s *Session) string { return filepath.Join(scratchDir(s), "session.jsonl") }

// persistNow keeps whatever the session's file holds, as a settled turn would.
func persistNow(s *Session, artifactID string) {
	if file, err := s.process.History(context.Background(), 0); err == nil && file != "" {
		releasePersist, _ := s.acquirePersist(context.Background())
		defer releasePersist()
		s.persistTranscript(&settledTurn{artifactID: artifactID, themes: len(s.committedThemes)}, file)
	}
}
