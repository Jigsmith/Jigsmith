# Rules for every artifact

- One page for one person, usable at 360 px and 1200 px wide, in light and dark mode (follow the system color scheme).
- No network access: no external scripts, fonts, images or styles.
- Quoted names and texts below are exact. "Button", "text field" and "switch" mean a control a screen reader finds with that role and name. A choice that is on is `aria-pressed="true"` for a button or `aria-checked="true"` for a switch.
- Every quoted text line is one text element, so its words are not split over several lines or elements.
- State survives a reload. When the saved state is changed from outside while the page is open, the page redraws from it.
- Long content scrolls. Nothing overlaps or is cut off.
- Numbers use no thousands separators.
