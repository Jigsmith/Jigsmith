---
id: Exh-w5sk
status: in_progress
deps: []
links: [Exh-rxbp]
created: 2027-01-01T01:06:07Z
type: bug
priority: 2
assignee: Max Omdal
tags: [security, render]
---
# Let an approved site accept WebSocket connections

Approving `https://host` for an artifact does not permit `wss://host`. CSP matches schemes, and an `https:` source does not match a `wss:` URL, so the browser refuses the socket. The allowlist stores only http(s) origins, so the owner cannot approve the socket either. The only way through is switching Network access to Any site, which is far wider than the one host the artifact needs.

## Design

Derive the WebSocket source from the approved origin where the CSP is built, in `connect-src` only. The allowlist keeps one row per origin and its http(s)-only rule.

## Acceptance Criteria

- An approved `https://host[:port]` also permits `wss://host[:port]`, and an approved loopback `http://` origin permits `ws://`
- WebSocket sources appear in no directive other than `connect-src`
- An empty allowlist still reaches nothing
- Any site is unchanged
- security.md describes the rule
