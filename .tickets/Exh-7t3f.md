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

Let a glance keep slightly stale values for one gallery visit. On phones, let the gallery follow a downward drag from the top and refresh on release. Keep the gallery free of refresh buttons at every width. Check access before reusing a picture and report initial and return paint times separately.

On a later visit during the same login, let a fresh authorized gallery listing unlock an encrypted picture while the ordinary sandbox renders current data. Keep only checked pixels for at most seven days. Exclude protected content, purge on pull or logout, and measure time to paint separately from time to current values.
