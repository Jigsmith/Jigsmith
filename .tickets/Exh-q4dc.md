---
id: Exh-q4dc
status: in_progress
deps: []
links: [Exh-69m8]
created: 2026-12-28T15:16:00Z
type: task
priority: 2
assignee: Max Omdal
tags: [docs]
---
# Put the demo link and a one-line pitch at the top of the README

The README never links the no-account demo at jigsmith.io/demo, which is the
fastest way for a new visitor to try Jigsmith. Outreach posts (Show HN,
r/selfhosted, Fosstodon) will send people to the repo, so the top of the README
should say what Jigsmith is in one line and link the demo, the website, the
self-hosting guide and the MCP docs.

The agent setup prompt also still clones the old `momja/Jigsmith` path, which
only works through GitHub's redirect.

## Acceptance criteria

1. Under the logo, a one-line pitch and a row of links: demo, website,
   self-hosting guide, MCP docs.
2. The agent setup prompt clones `https://github.com/Jigsmith/Jigsmith.git`.
3. A short "Support Jigsmith" section at the end invites a star and issues.
4. No other wording changes.
