# Tip splitter

- Text fields "Bill" (starts as `0`) and "People" (starts as `1`).
- Buttons "10%", "15%", "20%" and "25%": one is on at a time, starting with "15%".
- Text lines `Tip: $T`, `Total: $T` and `Each: $E`, with two decimals. Each share is rounded up to the next cent so the shares cover the total. The tip is rounded to the nearest cent, half up.
- If Bill is not a number from 0 to 1000000, or People is not a whole number from 1 to 100, show the text `Check the numbers` in place of the three lines.
- Work in whole cents. A bill has at most two decimals; more than two is invalid. An empty field is invalid.
- Button "Reset" restores the starting values.
