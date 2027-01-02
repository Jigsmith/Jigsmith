---
id: Exh-aux9
status: in_progress
deps: []
links: []
created: 2027-01-02T01:27:02Z
type: feature
priority: 1
assignee: Max Omdal
parent: av-g2dx
tags: [frontend, backend, account]
---
# Keep deleted artifacts in a trash for 30 days and restore them from Settings

Deleting an artifact is permanent after one browser confirm: versions, saved data and shares go with it. Move a deleted artifact to a trash instead, keep it for 30 days by default, and let its owner restore it from Settings.

## Acceptance Criteria

Every delete path moves the artifact to the trash with its versions, saved data, tags, assets and shares intact. A trashed artifact is unreachable everywhere except the trash: gallery, search, agents, MCP, mobile, public links, recipients, render URLs, schedules. Settings lists trashed artifacts with the date each is permanently deleted, and offers Restore and Delete permanently. Restoring brings everything back. Expired artifacts are purged automatically, bytes included. Retention defaults to 30 days and is configurable by the operator. Trashed artifacts count toward storage and the page says so. Account deletion still erases everything at once.

