/**
 * Measuring a twin profile against the player's games (9.3 extension, twins v2). Three runs share
 * the Rust command `measure_player_style`, always with the model the profile plays with:
 *
 * - **style**: the two style weights at the profile's rating, as in 9.3 (one pass);
 * - **autotune**: the model's rating around the player's converted one and the variability (a
 *   temperature other than 1 has to earn it); the style weights are left at 0, since they did not
 *   help to predict any player measured (I-67);
 * - **fixed**: the profile's current way of playing, hand-made or not, on every game.
 *
 * Each run is compared with the same model at the player's converted rating (`startingRating`):
 * what the twin plays like at its default. The fitted runs leave the most recent games out and are
 * used only if they predict them better; the interface says when the default wins.
 */
import { commands, events, type PlayerStyleMeasurement } from "@/bindings";
import type { Rhythm } from "@/utils/botRating";
import type { LocalEngine } from "@/utils/engines";
import { clampMaiaElo, MAIA_ELO_MAX } from "@/utils/humanBots";
import { chronological, type ProfileGame } from "@/utils/players/profileGames";
import { unwrap } from "@/utils/unwrap";
import {
    clampModelElo,
    type HumanModel,
    isDscModel,
    runMinutes,
    startingRating,
    sweepRatings,
} from "./humanModels";
import {
    type ResolvedPlay,
    rhythmOfGame,
    type TwinEvaluation,
    type TwinPlay,
    type TwinProfile,
} from "./savedTwins";
import { splitForFidelity } from "./twin";

export type TwinFitKind = TwinEvaluation["kind"];

/** Positions measured per pass: about a minute with Maia 3 5M or DSC. */
export const FIT_POSITIONS = 400;
/** Games read, most recent first. */
export const FIT_GAMES = 200;
/** Games a profile needs to be measured. */
export const FIT_MIN_GAMES = 20;
/** Checked games kept in an evaluation's strips. */
const MAX_STRIPS = 12;

type FitProfile = Pick<TwinProfile, "key" | "rating" | "platform">;

/** A rating the model can be measured at: Maia only inside its own range. */
function measurableElo(model: HumanModel, elo: number): number {
    return isDscModel(model) ? clampModelElo(model, elo) : clampMaiaElo(elo);
}

/** The rating the comparison is made at: the model's for the player, as a default twin plays. */
export function baselineElo(profile: FitProfile, play: ResolvedPlay): number {
    const start = startingRating(play.model, profile.platform, profile.rating ?? play.elo);
    return measurableElo(play.model, start);
}

/** Ratings measured besides the baseline. */
function ratingsTried(kind: TwinFitKind, profile: FitProfile, play: ResolvedPlay): number[] {
    if (kind === "autotune") return sweepRatings(play.model, baselineElo(profile, play));
    if (kind === "style" || kind === "fixed") return [measurableElo(play.model, play.elo)];
    return [];
}

/** Passes of the model a run makes. */
export function fitPasses(kind: TwinFitKind, profile: FitProfile, play: ResolvedPlay): number {
    return new Set([baselineElo(profile, play), ...ratingsTried(kind, profile, play)]).size;
}

/** About how long a run takes, as "a–b min". */
export function fitMinutes(kind: TwinFitKind, profile: FitProfile, play: ResolvedPlay): string {
    return runMinutes(play.model, fitPasses(kind, profile, play));
}

/** The rhythm a profile's games are played at: its own, or the most common one for the general. */
export function rhythmOfProfile(
    key: TwinProfile["key"],
    games: readonly Pick<ProfileGame, "timeControlCategory">[],
): Rhythm | null {
    if (key !== "general") return key;
    const counts = new Map<Rhythm, number>();
    for (const game of games) {
        const rhythm = rhythmOfGame(game);
        if (rhythm) counts.set(rhythm, (counts.get(rhythm) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function storedPlay(play: TwinPlay & { model: HumanModel }): TwinPlay {
    return {
        elo: play.elo,
        aggression: play.aggression,
        simplification: play.simplification,
        temperature: play.temperature,
        model: play.model,
    };
}

export function evaluationOf(
    kind: TwinFitKind,
    measurement: PlayerStyleMeasurement,
    baseElo: number,
    current: ResolvedPlay,
    gameDays: readonly (string | null)[] = [],
): TwinEvaluation {
    // Above Maia's range the strength filter plays the rest: the fitted rating replaces the
    // profile's only inside the range.
    const fittable = isDscModel(current.model) || current.elo <= MAIA_ELO_MAX;
    const play: TwinPlay =
        kind === "fixed"
            ? storedPlay(current)
            : kind === "autotune"
              ? {
                    elo: fittable ? measurement.elo : current.elo,
                    aggression: 0,
                    simplification: 0,
                    temperature: measurement.temperature,
                    model: current.model,
                }
              : {
                    elo: current.elo,
                    aggression: measurement.weightsAggression,
                    simplification: measurement.weightsSimplification,
                    temperature: current.temperature,
                    model: current.model,
                };
    // The games are listed newest first: the most recent strips, shown oldest first.
    const strips = [...measurement.strips]
        .sort((a, b) => a.game - b.game)
        .slice(0, MAX_STRIPS)
        .reverse()
        .map((strip) => ({ day: gameDays[strip.game] ?? null, ranks: strip.ranks }));
    return {
        at: new Date().toISOString(),
        kind,
        play,
        positions: measurement.testPositions,
        maiaElo: baseElo,
        maia: measurement.maia,
        twin: measurement.styled,
        improves: measurement.improves,
        aggression: {
            delta: measurement.aggression.delta,
            stdError: measurement.aggression.stdError,
        },
        simplification: {
            delta: measurement.simplification.delta,
            stdError: measurement.simplification.stdError,
        },
        eloFits: measurement.eloFits,
        strips,
    };
}

/**
 * Runs a measurement of a profile's games with the engine of the model it plays with. Returns
 * `null` when cancelled.
 */
export async function runTwinFit(options: {
    id: string;
    kind: TwinFitKind;
    games: readonly ProfileGame[];
    profile: FitProfile;
    play: ResolvedPlay;
    engine: LocalEngine;
    onProgress: (progress: number) => void;
}): Promise<TwinEvaluation | null> {
    const { id, kind, games, profile, play, engine, onProgress } = options;
    const own = chronological(games.filter((game) => !game.customStart))
        .reverse()
        .slice(0, FIT_GAMES);
    // A fixed configuration fits nothing, so every game checks it.
    const testKeys =
        kind === "fixed" ? null : new Set(splitForFidelity(own).test.map((game) => game.key));
    // The style is measured at the profile's rating, as in 9.3; the other runs compare with the
    // model at the player's converted rating.
    const base =
        kind === "style" ? measurableElo(play.model, play.elo) : baselineElo(profile, play);
    const unlisten = await events.progressEvent.listen(({ payload }) => {
        if (payload.id === id && !payload.finished) onProgress(payload.progress);
    });
    try {
        const measurement = unwrap(
            await commands.measurePlayerStyle({
                id,
                games: own.map((game) => ({
                    file: game.source.databasePath,
                    id: game.id,
                    playerWhite: game.isWhite,
                    opponentElo: game.opponentElo,
                    test: testKeys ? testKeys.has(game.key) : true,
                })),
                maiaPath: engine.path,
                maiaArgs: engine.args ?? [],
                elo: base,
                maxPositions: FIT_POSITIONS,
                extraElos: kind === "autotune" ? ratingsTried(kind, profile, play) : [],
                fitTemperature: kind === "autotune",
                fitStyle: kind !== "autotune",
                timeControl: rhythmOfProfile(profile.key, own),
                fixed:
                    kind === "fixed"
                        ? {
                              elo: measurableElo(play.model, play.elo),
                              aggression: play.aggression,
                              simplification: play.simplification,
                              temperature: play.temperature,
                          }
                        : null,
            }),
        );
        if (measurement.cancelled) return null;
        return evaluationOf(
            kind,
            measurement,
            base,
            play,
            own.map((game) => game.day),
        );
    } finally {
        unlisten();
    }
}
