---
id: Exh-n0cb
status: in_progress
deps: []
links: []
created: 2027-01-02T01:27:02Z
type: feature
priority: 1
assignee: Max Omdal
parent: av-g2dx
tags: [frontend, backend, account, security]
---
# List signed-in browsers and sign out everywhere else

Web sessions last 30 days and are revocable server-side rows, but nothing shows them. A person who loses a laptop cannot sign it out.

## Acceptance Criteria

Settings lists the account's signed-in browsers with a recognizable name, when each signed in and was last active, and marks this one. Each other session can be signed out, and one control signs out all others. Revocation takes effect on the next request and ends open event streams. Session ids never reach the page. Sign-in through Clerk is handled honestly: shown where Jigsmith can revoke it, otherwise left to Manage account.

