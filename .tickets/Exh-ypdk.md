---
id: Exh-ypdk
status: in_progress
deps: []
links: []
created: 2027-01-02T01:27:02Z
type: feature
priority: 1
assignee: Max Omdal
parent: av-g2dx
tags: [frontend, backend, account]
---
# Download the whole library from Settings

A person can only export one artifact at a time, and the HTML download leaves saved data out. Settings offers Delete account but no way to take everything first.

## Acceptance Criteria

Settings has one control that downloads a ZIP of every artifact the person owns: source, widget, saved data, stored assets, title, tags and dates, with a documented versioned manifest. Each artifact also opens as a file without Jigsmith. No credentials, tokens, keys, or other people's private data are included. Memory stays bounded for a large library, and a failure never yields a ZIP that looks complete. The Delete account section points to the download.

