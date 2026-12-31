# Game of Life

- A 48 by 48 board of square cells, drawn as large as fits, whose edges wrap around. Clicking or tapping a cell flips it.
- Text lines `Generation: N` and `Alive: N`. An empty board at generation 0 is the start.
- Button "Step" advances one generation. Button "Run" advances one generation about every 50 ms and becomes "Pause" while running.
- Button "Clear" empties the board, stops it and resets the generation to 0.
- Buttons "Glider", "R-pentomino" and "Acorn" clear the board, stop it, reset the generation to 0 and place that pattern near the middle.
- Button "Soup" does the same but fills the board from this rule: number the cells 0 to 2303 row by row, start with x = 1, and for each cell set x = (x * 1103515245 + 12345) mod 2^31; the cell is alive when floor(x / 65536) mod 3 is 0.
- The board and generation are saved. A reloaded board is paused.
