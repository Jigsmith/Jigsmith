---
id: Exh-c9r6
status: in_progress
deps: []
links: []
created: 2026-12-30T17:06:19Z
type: feature
priority: 2
assignee: Max Omdal
tags: [ui, agent]
---
# Choose the artifact's theme from the agent theme card

The agent's theme card (Exh-kw5z) sets the library theme and offers no way to follow the library default. Make it set the theme of the artifact open in Modify, with a first Library option that follows the library theme, like the picker in artifact settings.

## Acceptance Criteria

The card offers Library first, then every theme, with the artifact's current choice selected; choosing saves only that artifact's theme and leaves the library theme unchanged; choosing Library clears the artifact's override; cancel changes nothing; the agent result and history name the outcome, including Library, and older saved outcomes still read correctly; tests cover the API, agent extension, template, controller and browser flow.

