---
id: Exh-i1ov
status: in_progress
deps: []
links: []
created: 2027-01-01T19:28:49Z
type: feature
priority: 2
assignee: Max Omdal
---
# Open the phone's Modify conversation as a bottom sheet

On a phone, opening the conversation in Modify shrank the artifact into a floating picture over the chat. The picture sat on the words, could hang off the edge of the screen, and did not read as the way back; the round chat button beside the message bar also took width from the message field.

Keep the artifact where it is and raise the conversation over it as a bottom sheet, sized by one handle on its top edge: closed, half the window, or full with a strip of the artifact left to tap back to. The chat button moves into the message bar's button row, so the bar has the phone's full width.

While the agent works, the "Working…" toast covered the artifact. The boiling brush now shows that in the message field, and on the bar's Modify button in Use. Toasts remain for outcomes and for anything more than plain working.

Wide windows keep the floating picture.

## Acceptance Criteria

On a phone the artifact never moves or shrinks when the conversation opens; the sheet drags, taps and steps by arrow key between closed, half and full, and follows the keyboard; a full sheet leaves a dimmed strip that returns to the artifact; Stop and History stay pressable under the handle; plain working is shown in the bar and announced, with no toast over the artifact; wide windows are unchanged.

