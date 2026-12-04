# Onyx Chess Lab 0.30.0

Bots and twins that play more like people with the new Complete installation (DSC-79M and Maia 3 79M), bots up to 3000, your own strengths and weaknesses in Preparation, and several fixes in Tactics, Endgames and games against bots.

## Complete installation

- Recommended engines now offers two options: Basic (about 700 MB, Maia 3) and Complete (about 1.3 GB, adds Maia 3 79M and DSC-79M, more realistic human models, especially from club level). Complete is recommended when you have at least 5 GB free; "Details" lists the models and their licenses.
- If you already have Maia 3, a discreet line offers "Move to Complete (about 600 MB)". If Complete fails or you cancel it, Basic keeps working and the button becomes "Finish the Complete installation".
- In Engines, the Maia card has an "Optional improvements" section to install or remove each model separately. Reinstalling Maia doesn't delete them.
- The repertoire generator, key positions, repertoire difficulty and Tactics candidates read Maia's probabilities directly: about 11 times faster, with exact probabilities instead of 16 samples. The difficulty says "Maia's probabilities".

## Bots

- With the Complete installation, catalog bots play with DSC-79M, calibrated for each level; above 2400 DSC replaces the Stockfish filter. Without it they keep playing with Maia 3.
- New section in Engines, "Human model of the bots": Automatic (recommended), Maia 3 or DSC. The bot form shows which engine it plays with and, when Complete would make it more realistic, a notice you can dismiss.
- Four new bots: Alonso (2850), Bianca (2900), Cristóbal (2950) and Dalia (3000). The catalog, the explorer, generated players and tournaments now go up to 3000.
- After a rematch, the notation of the new game showed the previous game's result (for example "Black wins 0-1") from the first move. Each game now starts without a result. In a rematch with swapped colors against a twin, the game no longer keeps the twin data of the previous color.

## Twins

- A profile on "Automatic" plays with the most faithful installed model for the player's level: DSC from club level (about 1300 on chess.com), Maia 3 79M below that, and Maia 3 5M without the Complete installation.
- The editor has a "Human model" selector and shows the rating on the model's scale, with the platform rating for reference. Autotune searches the model's rating around the player's converted rating.
- "Evaluate these settings" shows first choice, top 3 and a game-by-game strip with where the real move ranked. If a profile was fitted with another model, a notice offers "Retune with DSC-79M".
- If a profile's model is no longer installed, the twin plays with Maia 3 5M at the player's level and the editor tells you. Saved twins still open in earlier versions.

## Players

- Your own accounts now have "Strengths and weaknesses" in Preparation: openings above and below what the ratings predict with each color, structures, kinds of game and phases. Before, it only appeared for rivals.
- Training → Priorities links to it with "All strengths and weaknesses".

## Tactics

- In Woodpecker sets, after finishing a cycle the card stayed on "Next: 1" and "Continue at puzzle 1" instead of offering the next cycle, and each visit to the set recorded the same cycle again. The finished cycle now stays closed, and repeated cycles that were already saved are corrected when the app opens.
- The "Configure" button on the cards is no longer cut off: Review and Configure share the width and the delete button only takes its own space.

## Endgames

- The practical opponent said "Maia not installed" even when it was installed, if you had switched it off in the analysis panel. That switch now only affects analysis, and the same goes for Stockfish in the best defense, the objective checks, tournaments and Tactics candidates.
- The practical opponent always uses Maia 3 and never DSC, which has a different rating scale and needs the game's history.

Your repertoires, studies, books, training progress, databases, analyses, twins and settings are preserved.
