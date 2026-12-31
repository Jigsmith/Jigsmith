---
id: Exh-1vxc
status: in_progress
deps: []
links: []
created: 2026-12-31T06:12:24Z
type: feature
priority: 2
assignee: Max Omdal
tags: [ios, agent, mobile]
---
# Bring the iPhone app up to date with the web app

The iPhone app last gained features in mid-December. Since then the web app has added guided questions, artifact themes, private saved data and conversations that survive an idle wait. Bring each of these to the app where it applies.

## Acceptance Criteria

Questions appear one at a time with Back, Next, a skip confirmation and free-form detail; the agent can offer the theme choice and the app shows it, without older app builds ever receiving a card they cannot show; owners can set an artifact's theme and keep its saved data private from agents; the chat says when saved data is private; a question left waiting past the idle limit can still be answered from the phone; answered questions and theme choices appear in live chats and in History; settings links open the agent section; new copy is translated; Go, TypeScript and Swift tests cover the changes.

