---
id: Exh-3kq7
status: in_progress
deps: []
links: []
created: 2027-01-02T06:32:15Z
type: feature
priority: 2
assignee: Max Omdal
tags: [frontend, backend, ui]
---
# Show storage usage ring at the bottom right of the gallery rail

The desktop gallery side panel has no at-a-glance usage indicator. Add a circular usage ring pinned to the bottom right of the rail showing stored bytes against the owner's resolved storage allowance. It opens Settings storage for details. Only desktop gets the ring: load it with HTMX on desktop so mobile never requests or receives the ring markup.

## Acceptance Criteria

Desktop gallery spaces show a usage ring at the bottom right of the side panel with used bytes, limit and percentage. The ring is loaded by HTMX through a /partials route rather than embedded in the initial page HTML. Mobile viewports neither request nor render the ring, and the desktop-only CSS hides it there. Unlimited instances show no ring. The partial is owner-scoped and carries no privilege.

