# Spending chart

- Text fields "Label" and "Amount", and button "Add expense". An amount is a number above 0 and up to 1000000 with at most two decimals. A label is trimmed and must not be empty. If either is wrong, show the text `Enter a label and an amount` until the next valid add, and keep the fields. After a valid add, empty both.
- Expenses with the same label, ignoring case, add up into one group that keeps the first spelling.
- A horizontal bar chart has one bar per group, longest first; equal amounts keep the order they were first added. Bar lengths are proportional to the amounts, and the largest fills the available width.
- Next to each bar is the text line `<label>: $A (P%)`, with two decimals for the amount and one for the share of the total, rounded half up.
- Text line `Total: $T`.
- Button "Remove <label>" deletes a group. Button "Undo" brings back the last removed group with its amount and its place in the first-added order; it is disabled when there is nothing to undo. Undo history need not be saved.
