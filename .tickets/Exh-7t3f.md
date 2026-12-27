---
id: Exh-7t3f
status: closed
deps: []
links: []
created: 2026-12-26T21:05:08Z
type: feature
priority: 2
assignee: Max Omdal
---
# Paint gallery glances in a browser image sandbox

Build an alternative to per-card iframe documents for gallery previews. Preserve existing isolation and rendering rules, retain the secure frame for unsupported content and measure a twofold improvement in gallery paint time against the current renderer.

Let a glance keep slightly stale values for one gallery visit. Support pull-to-refresh and a keyboard-accessible refresh button. Check access before reusing a picture and report initial and return paint times separately.
