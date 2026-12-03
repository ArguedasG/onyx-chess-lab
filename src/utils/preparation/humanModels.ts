/**
 * The human-move models a twin can play with (plan "modelos humanos v2", step 4) and the rating
 * each one takes. Maia 3 5M is the managed installation every twin can count on; Maia 3 79M and
 * DSC-79M come with the Complete installation.
 *
 * The rating a player has on a platform is not the one a model predicts them best at: the twin
 * bench (`docs/market-study-3.es.md`, I-67 and I-82) measured, on chess.com blitz and rapid
 * players from ~1000 to ~2300, the best Maia rating at about +700 at 1000, +500 at 1300, +150 at
 * 1700 and −200 at 2300, and the best DSC rating at about +400 below 1300, the real one from ~1350
 * to ~2000 and −300 at 2300. The tables below follow those measurements; the autotune then sweeps
 * around them. Lichess ratings are Maia's own scale; other sources (over the board) are not
 * measured and are taken as they are.
 */
import type { LocalEngine } from "@/utils/engines";
import { MAIA_ELO_MAX, MAIA_ELO_MIN } from "@/utils/humanBots";
import { preferredMaia } from "@/utils/maiaChoice";
import { isManagedAddon } from "@/utils/managedMaia";
import { TWIN_ELO_MAX } from "./twin";

export const HUMAN_MODELS = ["maia3", "maia3-79m", "dsc-79m"] as const;
export type HumanModel = (typeof HUMAN_MODELS)[number];

export const RATING_PLATFORMS = ["chesscom", "lichess", "other"] as const;
export type RatingPlatform = (typeof RATING_PLATFORMS)[number];

/** DSC's rating range used by twins (its engine accepts 0 to 5000). */
export const DSC_ELO_MIN = 400;
export const DSC_ELO_MAX = 3200;

/** From this Maia-scale level (about 1300 of chess.com blitz) DSC predicts better than Maia 79M. */
const DSC_FROM_LEVEL = 1800;

/** Offset to add to a chess.com rating, by rating (linear in between, flat outside). */
const MAIA_FROM_CHESSCOM: readonly [number, number][] = [
    [1000, 700],
    [1300, 550],
    [1700, 200],
    [2000, 0],
    [2300, -200],
];
const DSC_FROM_CHESSCOM: readonly [number, number][] = [
    [1200, 400],
    [1500, 100],
    [1700, 0],
    [2000, 0],
    [2300, -300],
];

/** Minutes a pass of 400 positions takes on a CPU, to tell the user how long a run lasts. */
const PASS_MINUTES: Record<HumanModel, number> = {
    maia3: 0.5,
    "maia3-79m": 2,
    "dsc-79m": 1,
};

export function humanModelName(model: HumanModel): string {
    if (model === "maia3-79m") return "Maia 3 79M";
    if (model === "dsc-79m") return "DSC-79M";
    return "Maia 3 5M";
}

export function isDscModel(model: HumanModel): boolean {
    return model === "dsc-79m";
}

/** The ratings a model accepts for a twin. Maia's go above its own range with the strength filter. */
export function modelEloRange(model: HumanModel): { min: number; max: number } {
    return isDscModel(model)
        ? { min: DSC_ELO_MIN, max: DSC_ELO_MAX }
        : { min: MAIA_ELO_MIN, max: TWIN_ELO_MAX };
}

export function clampModelElo(model: HumanModel, value: number): number {
    const { min, max } = modelEloRange(model);
    return Math.max(min, Math.min(max, Math.round(value)));
}

/** Where a game was played, from its PGN site. */
export function platformOfSite(site: string | null | undefined): RatingPlatform {
    const value = (site ?? "").toLowerCase();
    if (value.includes("chess.com")) return "chesscom";
    if (value.includes("lichess")) return "lichess";
    return "other";
}

/** The platform most of the games come from. */
export function platformOfGames(games: readonly { site: string }[]): RatingPlatform {
    const counts = new Map<RatingPlatform, number>();
    for (const game of games) {
        const platform = platformOfSite(game.site);
        counts.set(platform, (counts.get(platform) ?? 0) + 1);
    }
    let best: RatingPlatform = "other";
    for (const platform of RATING_PLATFORMS) {
        if ((counts.get(platform) ?? 0) > (counts.get(best) ?? 0)) best = platform;
    }
    return best;
}

function offsetAt(table: readonly [number, number][], rating: number): number {
    if (rating <= table[0][0]) return table[0][1];
    for (let index = 1; index < table.length; index++) {
        const [x1, y1] = table[index];
        if (rating <= x1) {
            const [x0, y0] = table[index - 1];
            return y0 + ((y1 - y0) * (rating - x0)) / (x1 - x0);
        }
    }
    return table[table.length - 1][1];
}

/** The rating a model starts from for a player with `rating` on `platform`. */
export function startingRating(
    model: HumanModel,
    platform: RatingPlatform | undefined,
    rating: number,
): number {
    const table = isDscModel(model) ? DSC_FROM_CHESSCOM : MAIA_FROM_CHESSCOM;
    const offset = platform === "chesscom" ? offsetAt(table, rating) : 0;
    // Rounded to 25 so the sweep lands on round ratings.
    return clampModelElo(model, Math.round((rating + offset) / 25) * 25);
}

/**
 * The model a twin plays with when nobody chose one: DSC from club level (or whenever Maia 79M is
 * missing, since it also beats Maia 5M below), Maia 79M below, and Maia 5M without the Complete
 * installation.
 */
export function autoModel(
    installed: ReadonlySet<HumanModel>,
    platform: RatingPlatform | undefined,
    rating: number,
): HumanModel {
    const level = startingRating("maia3", platform, rating);
    if (installed.has("dsc-79m") && (level >= DSC_FROM_LEVEL || !installed.has("maia3-79m"))) {
        return "dsc-79m";
    }
    if (installed.has("maia3-79m")) return "maia3-79m";
    return "maia3";
}

/**
 * Ratings the autotune tries around the starting one: a wide sweep with Maia 5M, which is fast,
 * and a shorter one with the larger models. Maia is only fitted inside its own range.
 */
export function sweepRatings(model: HumanModel, start: number): number[] {
    const offsets =
        model === "maia3"
            ? [-300, -200, -100, 0, 100, 200, 300]
            : model === "maia3-79m"
              ? [-200, 0, 200]
              : [-200, -100, 0, 100, 200];
    const { min, max } = isDscModel(model)
        ? { min: DSC_ELO_MIN, max: DSC_ELO_MAX }
        : { min: MAIA_ELO_MIN, max: MAIA_ELO_MAX };
    const values = offsets.map((offset) => Math.max(min, Math.min(max, start + offset)));
    return values.filter((value, index) => values.indexOf(value) === index);
}

/** About how long `passes` passes of a model take, as "a–b min". */
export function runMinutes(model: HumanModel, passes: number): string {
    const low = Math.max(1, Math.round(passes * PASS_MINUTES[model]));
    return `${low}–${low * 2} min`;
}

/** The model of an engine entry, or `null` for engines that are none of them. */
export function modelOfEngine(engine: LocalEngine): HumanModel | null {
    if (isManagedAddon(engine, "dsc-79m")) return "dsc-79m";
    if (isManagedAddon(engine, "maia3-79m")) return "maia3-79m";
    const file = (engine.path ?? "").split(/[\\/]/).pop()?.toLowerCase() ?? "";
    const stem = file.replace(/\.exe$/, "");
    if (stem === "dsc-79m") return "dsc-79m";
    if (stem === "maia3-79m") return "maia3-79m";
    return null;
}

/** The installed engine of each model: Onyx's own first, then one added by hand. */
export function humanModelEngines(
    engines: readonly LocalEngine[] | null | undefined,
): Map<HumanModel, LocalEngine> {
    const result = new Map<HumanModel, LocalEngine>();
    const maia = preferredMaia(engines);
    if (maia) result.set("maia3", maia);
    const local = (engines ?? []).filter((engine) => Boolean(engine.path));
    for (const model of ["maia3-79m", "dsc-79m"] as const) {
        const managed = local.find((engine) => isManagedAddon(engine, model));
        const other = local.find((engine) => modelOfEngine(engine) === model);
        const chosen = managed ?? other;
        if (chosen) result.set(model, chosen);
    }
    return result;
}
