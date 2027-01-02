---
id: Exh-wkq7
status: in_progress
deps: []
links: []
created: 2027-01-02T01:27:02Z
type: chore
priority: 1
assignee: Max Omdal
tags: [cleanup, backend, frontend]
---
# Remove collections

Collections are an unfinished feature: a gallery filter and an API, with no way to create one in any client. We are not shipping it. Remove the filter, the routes, the store code and the tables. Tags stay.

## Acceptance Criteria

No collections code, route, copy, table or current documentation remains. Tags and tag filters are unchanged. Old gallery links carrying ?collection= still open. Fresh installs and upgrades both work.

