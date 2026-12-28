---
id: Exh-d3ql
status: closed
deps: []
links: []
created: 2026-12-28T05:46:38Z
type: bug
priority: 2
assignee: Max Omdal
tags: [agent, ui, ux]
---
# Keep the Settings link with the missing-key refusal in Modify

UI audit finding 22 (A10). On a BYOK instance with no key, a first build prints 'No API key is set up' twice in the Modify conversation, and Review request leaves the sentence over the composer without the Settings link.

## Acceptance Criteria

In both the conversation and the artifact composer, the missing-key refusal appears once, with a link to /settings#agent beside the retained brief; it is announced once; it clears when a session starts.


## Notes

**2026-12-28T06:32:23Z**

The session owns the missing-key notice (modify.tmpl modifyKeyNotice, one per composer layout); a refused send is marked 'announced'. Send stays enabled so the person can retry after adding a key elsewhere. Keeping the brief across a visit to Settings is UI audit finding 23.
