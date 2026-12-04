/**
 * The strength scale of each human model a catalog bot can play with: the rating it is asked for
 * to play at a bot level. Kept apart from `botModel.ts` so `humanBots.ts` can use it.
 *
 * DSC's strength scale is not Maia's: at the same requested rating it is weaker at 1200 and much
 * stronger from 2000 up. `DSC_BOT_RATINGS` is the calibration measured with duels against the
 * catalog bots of each level (`src-tauri/src/model_duel.rs`): up to 2400, Maia 3 5M at that level;
 * above, Maia 3 5M 2400 with the Stockfish filter. Above 2400 DSC replaces that filter.
 */
export const BOT_MODELS = ["maia3", "dsc-79m"] as const;
export type BotModel = (typeof BOT_MODELS)[number];

/**
 * Bot level → rating passed to DSC, linear in between and flat outside. Duels of 2026-12-02 (40
 * games per point, `Calibración DSC` in the experiments folder), DSC's score against the bot:
 * 800: 980 −179, 1120 −44, 1180 +74 (19 games); 1200: 1280 −44, 1320 −9; 1600: 1580 +26;
 * 2000: 1740 +9, 1880 +203; 2400: 1900 +35, 1980 +53, 2040 +215, 2080 +147, 2180 +80;
 * 2600: 2330 −61; 2800: 2480 −89 (32), 2550 ±0 (26). Each value is where the score crosses 50 %,
 * from the nearest points and a slope of about 1.3 Elo of strength per point of DSC rating.
 * Maia's ladder flattens near 2400, so its 2400 bot needs little more than its 2000 one; the
 * filtered bots above it are much stronger.
 *
 * Above 2800 DSC stops getting stronger (2026-12-03, against the 2800 bot: 2640 ±0, 2730 −48,
 * 2900 −64), so it stays at 2550 and the Stockfish filter, with DSC's own margins
 * (`bot_strength.rs`), takes the bot to 3000.
 */
const DSC_BOT_RATINGS: readonly [number, number][] = [
    [800, 1150],
    [1200, 1325],
    [1600, 1560],
    [2000, 1735],
    [2400, 1880],
    [2600, 2375],
    [2800, 2550],
];

/** The rating DSC is asked for so it plays like the catalog bot of `level`. */
export function dscBotRating(level: number): number {
    const table = DSC_BOT_RATINGS;
    if (level <= table[0][0]) return table[0][1];
    for (let index = 1; index < table.length; index++) {
        const [x1, y1] = table[index];
        if (level <= x1) {
            const [x0, y0] = table[index - 1];
            return Math.round(y0 + ((y1 - y0) * (level - x0)) / (x1 - x0));
        }
    }
    return table[table.length - 1][1];
}

/** The rating a model is asked for to play at a bot level. */
export function botModelRating(model: BotModel, level: number): number {
    return model === "dsc-79m" ? dscBotRating(level) : level;
}
