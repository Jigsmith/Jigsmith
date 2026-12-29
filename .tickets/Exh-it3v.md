---
id: Exh-it3v
status: in_progress
deps: []
links: []
created: 2026-12-29T16:40:00Z
type: bug
priority: 1
assignee: Max Omdal
tags: [test, browser]
---
# Wait for the Needs review header in the settings history browser test

`TestSettingsNavigationPreservesEditsAfterSaveAndConflictBrowser` failed on main on Dec 28 (run 52367977382, commit e0d84779) and passed on the next push, which changed nothing it covers. After Save it waits for the network review panel, then reads the header once. `applySavedArtifact` shows the review panel before it returns, but the editor session only writes the header after every section's save and `idle()` settle, so the panel's origins can draw while the header still says Saving.

## Acceptance Criteria

The test polls for the header's Needs review state and the Review network access message, like every other browser test that asserts it. No scenario or assertion is removed.
