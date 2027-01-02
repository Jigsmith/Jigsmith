---
id: Exh-x219
status: closed
deps: []
links: []
created: 2026-12-31T07:46:31Z
type: feature
priority: 2
assignee: Max Omdal
tags: [ios, mobile, security]
---
# Show the web gallery and artifact pages inside the iPhone app

The native copies of chat, themes, questions, history and the editor fall
behind the web app and lose its details. Show the web app’s own pages in a web
view, and keep native code for what only the device can do: sign-in, Home Screen
widgets, templates for them and device settings.

## Acceptance Criteria

- Gallery, artifact, Modify, editor, history and New are the server’s pages.
- The device’s page session reaches those pages only. It ends with the device,
  and never reaches settings, keys, connections, devices or administration.
- The app asks once before a request reaches an AI provider.
- Sign-out removes what the pages kept on the device.
- Pages fit the safe areas, the keyboard, dark mode and large text.
- Native screens use the gallery’s type and colors.
