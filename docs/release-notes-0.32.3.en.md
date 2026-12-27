# Onyx Chess Lab 0.32.3

Building repertoires by hand is much faster and more comfortable, and problems reported by users in the Linux AppImage, the game setup and the window are fixed.

## Building repertoires

- Coverage is calculated by reading the database only once, instead of once per position. In a database of 13 million games, a repertoire of 53 positions goes from almost two minutes to about 9 seconds, and each new move takes about 2 seconds or none, because Onyx looks up the most played replies in advance.
- The "Build" panel makes better use of the space: each of the opponent's moves takes one line, and the next gap, the biggest gap and the coverage are always in view.
- After choosing your reply, the other moves of the database stay under "Other options".
- There are 20 quick starts: 8 for White, 6 against 1.e4 and 6 against 1.d4.
- There is a single notice to save the changes, instead of two.
- Building a repertoire by playing moves by hand can no longer end in an error screen.
- A repertoire that begins with a quick start is no longer shown as complete without any reply prepared.

## Linux (AppImage)

- Onyx opens again on distributions with recent graphics drivers, such as Manjaro and Arch. It used to close with the error EGL_BAD_PARAMETER.
- Installing Maia 3 from the AppImage no longer fails: Onyx passed on variables of the AppImage itself that kept its Python from starting.
- The window no longer crashes when it shows an emoji on systems with COLRv1 color fonts. If that is the only emoji font of the system, emoji are shown as boxes.

## Games and window

- When setting up a game against an engine, opening a list no longer moves or shrinks the panels, and the White and Black forms fit side by side in less space.
- The minimize and maximize buttons change color on hover, and so do the rows of Players, Tournaments and the repertoire generator.
- The error screen only links to Onyx's GitHub. The Discord server it showed did not belong to this project.

Your repertoires, studies, books, training progress, databases, analyses, twins and settings are preserved.
