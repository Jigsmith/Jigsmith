---
id: Exh-z0gc
status: in_progress
deps: []
links: []
created: 2026-12-28T05:45:36Z
type: bug
priority: 2
assignee: Max Omdal
---
# Say when a missing API key is blocking an unbuilt artifact

UI audit finding 23 (A11). With their own-key setup and no key saved, a member who reopens a placeholder made by New sees 'Waiting for its first build' and an empty Modify composer, with nothing saying setup is blocking it.

## Acceptance Criteria

Reopening Modify with no API key says the agent needs a key and links to Settings, before anything is sent. The placeholder does not claim a build is under way. Nothing is resent automatically.

