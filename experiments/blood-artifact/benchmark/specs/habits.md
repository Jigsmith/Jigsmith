# Habit week

- Three habits, "Read", "Walk" and "Stretch", each with seven day switches named `<habit> <day>`, such as "Read Mon", from Mon to Sun. All start off.
- For each habit, the text line `<habit>: N of 7, best run R`, where R is the longest run of consecutive days that are on. Sunday does not wrap to Monday.
- Text line `Week: P%`, the share of all 21 switches that are on, rounded to the nearest whole percent, half up.
- Text field "New habit" and button "Add habit" add a habit with all days off. Trim the name. Ignore an empty name or one that already exists. The field empties after adding.
- Each habit has a button "Remove <habit>".
- Button "Clear week" turns every switch off and keeps the habits. With no habits, the week is 0%.
