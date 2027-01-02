package store

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

var rawArtifacts = regexp.MustCompile(`\b(?:FROM|JOIN|UPDATE)\s+artifacts\b`)

// TestOnlyTheTrashNamesTheArtifactsTable keeps trashed artifacts out of every
// query that has not been looked at. A query reads live_artifacts, or is an
// UPDATE that says "trashed_at IS NULL" itself, because a view cannot be
// written to. Everything else needs a line here saying why it may reach into
// the trash.
func TestOnlyTheTrashNamesTheArtifactsTable(t *testing.T) {
	allowed := map[string]string{
		"trash.go": "the trash itself",
		"connection_withdrawal.go: JOIN artifacts a ON a.id=g.artifact_id AND a.owner_id=g.viewer_id":                                                                    "a withdrawn connection must still be withdrawn when the artifact is restored",
		"duplicate.go: if err := tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM artifacts WHERE id=? AND owner_id=?)`, d.ID, ownerID).Scan(&exists); err != nil {": "a replayed request must find the copy it already made, wherever it is now",
		"migration_repair.go: SELECT id, links_approved FROM artifacts WHERE links_approved <> 0`,":                                                                      "runs before the trash exists",
		"migration_repair.go: `UPDATE artifacts": "runs before the trash exists",
		"sqlite.go: if _, err := tx.ExecContext(ctx, \"UPDATE artifacts SET look = ? WHERE id = ?\", a.Look, a.ID); err != nil {":                                   "the row this transaction has just inserted",
		"sqlite.go: rows, err := s.db.QueryContext(ctx, \"SELECT id, source_blob_id FROM artifacts WHERE source_text = ''\")":                                       "search text is filled in for every row, so a restored one is searchable",
		"sqlite.go: if _, err := s.db.ExecContext(ctx, \"UPDATE artifacts SET source_text = ? WHERE id = ?\", ExtractSearchText(string(body)), p.id); err != nil {": "search text is filled in for every row, so a restored one is searchable",
		"sqlite_account.go: SELECT (SELECT COUNT(*) FROM artifacts WHERE owner_id = ?),":                                                                            "deleting an account erases the trash, so its summary counts it",
		"sqlite_account.go: WHERE artifact_id IN (SELECT id FROM artifacts WHERE owner_id = ?)) +":                                                                  "deleting an account erases the trash, so its summary counts it",
		"sqlite_account.go: WHERE artifact_id IN (SELECT id FROM artifacts WHERE owner_id = ?))`":                                                                   "deleting an account erases the trash, so its summary counts it",
		"sqlite_account.go: \"DELETE FROM artifacts WHERE owner_id = ?\",":                                                                                          "deleting an account erases the trash",
	}
	used := map[string]bool{}
	files, err := filepath.Glob("*.go")
	require.NoError(t, err)
	for _, file := range files {
		if strings.HasSuffix(file, "_test.go") {
			continue
		}
		source, err := os.ReadFile(file)
		require.NoError(t, err)
		lines := strings.Split(string(source), "\n")
		for i, line := range lines {
			if !rawArtifacts.MatchString(line) || strings.HasPrefix(strings.TrimSpace(line), "//") {
				continue
			}
			// An UPDATE may put its WHERE on the next line.
			statement := strings.Join(lines[i:min(i+2, len(lines))], "\n")
			if strings.Contains(line, "UPDATE artifacts") && strings.Contains(statement, "trashed_at IS NULL") {
				continue
			}
			key := file + ": " + strings.TrimSpace(line)
			if _, ok := allowed[file]; ok {
				key = file
			}
			used[key] = true
			assert.Contains(t, allowed, key, "%s:%d reads or writes trashed artifacts; use live_artifacts", file, i+1)
		}
	}
	for key := range allowed {
		assert.Contains(t, used, key, "this exception is no longer used")
	}
}
