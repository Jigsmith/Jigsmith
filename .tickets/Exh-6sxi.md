---
id: Exh-6sxi
status: in_progress
deps: []
links: []
created: 2026-12-28T05:47:13Z
type: bug
priority: 1
assignee: Max Omdal
tags: [ui, agent]
---
# Give each agent provider its own model in Settings

Settings → Agent: the model field keeps the previous provider's model when the provider changes (pick OpenAI then Google Gemini: gpt-5.2 stays and would be submitted). UI audit finding 19 (A7).

## Acceptance Criteria

Picking another provider shows that provider's suggested model, or what was typed for it earlier; going back restores the earlier choice. Loading a saved key with no model still leaves the field blank.

