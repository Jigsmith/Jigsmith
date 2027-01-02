---
id: Exh-3kq7
status: closed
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


## Notes

**2027-01-02T06:57:53Z**

Implemented /partials/storage-usage plus desktop-only HTMX trigger gated by matchMedia('(min-width: 768px)') so phones never request or receive ring markup. Ring uses resolved storage allowance and owner-scoped StorageUsage, links to /settings#storage, shows warning/danger levels at 80/100%, saturates at 100%, and returns 204 on unlimited instances. Verified with unit tests, Chromium desktop/mobile network+layout test, screenshots in /tmp/jig-review/Exh-3kq7, and targeted gallery/catalog/route-walk suites.

**2027-01-02T07:22:13Z**

Round 2 updates: HTMX trigger is revealed (IntersectionObserver), so phones never observe or request the hidden slot, desktop space swaps reload the ring, and widening a phone to desktop reveals it. The desktop rail is viewport-height with independently scrolling filters and a separate ring footer row, preventing overlap on crowded filter lists. Settings link renders only for signed-in accounts; public visitors receive 204; percentages use exact integer arithmetic. Tests cover navigation, resize, crowded-filter hit-testing, owner scope, public denial, and exact percentages.
