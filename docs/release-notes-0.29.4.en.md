# Onyx Chess Lab 0.29.4

Maia 3's Repair button works again when an earlier installation stopped before downloading the model, and View solution in Tactics now plays the line on the main board.

## Maia 3

- If an earlier Maia 3 installation stopped before the model finished downloading (the app was closed, the download was cancelled or the connection dropped), Repair failed at once with "The system cannot find the path specified" and kept failing. It now installs Maia 3 again from scratch.
- The repair notice now says when an earlier installation didn't finish, instead of always blaming the data folder move.

## Tactics

- View solution showed a board that had no size: you heard the moves but saw nothing. Now the dialog only asks you to confirm, and the line plays on the board of the session, move by move and with sound.
- The side panel shows the line with the current move (click any move to jump to it), buttons for back to the start, previous move, play or pause and next move, and Practice solution, which returns to the puzzle's position.
- While the solution is shown, Hint and View solution are turned off. The solution's PGN comments appear when you confirm, not as soon as the dialog opens.

Your repertoires, studies, books, training progress, databases, analyses and settings are preserved.
