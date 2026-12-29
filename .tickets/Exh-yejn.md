---
id: Exh-yejn
status: in_progress
deps: []
links: []
created: 2026-12-29T02:37:24Z
type: task
priority: 2
assignee: Max Omdal
---
# Speed up the slowest internal/api tests

internal/api runs its tests one at a time, and in a November log 39 of 961 tests took 45% of the time. Re-measure, then remove wasted waiting and repeated setup from the slowest ones.

## Acceptance Criteria

- Every scenario and assertion in the changed tests is kept.
- Before and after times are recorded in the PR.

