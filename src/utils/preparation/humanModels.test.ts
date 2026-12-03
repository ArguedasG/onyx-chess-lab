import { describe, expect, it } from "vitest";
import type { PlayerStyleMeasurement } from "@/bindings";
import type { LocalEngine } from "@/utils/engines";
import {
    autoModel,
    type HumanModel,
    humanModelEngines,
    platformOfGames,
    platformOfSite,
    startingRating,
    sweepRatings,
} from "./humanModels";
import { resolvePlay, type TwinProfile } from "./savedTwins";
import { evaluationOf, rhythmOfProfile } from "./twinFit";

const all = new Set<HumanModel>(["maia3", "maia3-79m", "dsc-79m"]);
const basic = new Set<HumanModel>(["maia3"]);

describe("ratings of each model", () => {
    it("reads the platform from the PGN site", () => {
        expect(platformOfSite("Chess.com")).toBe("chesscom");
        expect(platformOfSite("https://lichess.org/abcd1234")).toBe("lichess");
        expect(platformOfSite("San José CRC")).toBe("other");
        expect(
            platformOfGames([
                { site: "Chess.com" },
                { site: "Chess.com" },
                { site: "lichess.org" },
            ]),
        ).toBe("chesscom");
    });

    it("converts chess.com ratings as the twin bench measured", () => {
        // Maia: +700 at 1000, +150-ish at 1700, −200 at 2300.
        expect(startingRating("maia3", "chesscom", 1000)).toBe(1700);
        expect(startingRating("maia3", "chesscom", 1700)).toBe(1900);
        expect(startingRating("maia3", "chesscom", 2300)).toBe(2100);
        expect(startingRating("maia3-79m", "chesscom", 1045)).toBe(1725);
        // DSC: +400 low, the real one in the middle, −300 at 2300.
        expect(startingRating("dsc-79m", "chesscom", 1045)).toBe(1450);
        expect(startingRating("dsc-79m", "chesscom", 1800)).toBe(1800);
        expect(startingRating("dsc-79m", "chesscom", 2316)).toBe(2025);
        // Lichess is Maia's scale; other sources are not measured.
        expect(startingRating("maia3", "lichess", 1500)).toBe(1500);
        expect(startingRating("maia3", "other", 2450)).toBe(2450);
        expect(startingRating("maia3", undefined, 300)).toBe(600);
    });

    it("picks DSC from club level, Maia 79M below and Maia 5M without the Complete installation", () => {
        expect(autoModel(all, "chesscom", 1000)).toBe("maia3-79m");
        expect(autoModel(all, "chesscom", 1336)).toBe("dsc-79m");
        expect(autoModel(all, "other", 2500)).toBe("dsc-79m");
        expect(autoModel(new Set<HumanModel>(["maia3", "dsc-79m"]), "chesscom", 1000)).toBe(
            "dsc-79m",
        );
        expect(autoModel(basic, "chesscom", 2000)).toBe("maia3");
    });

    it("sweeps widely with Maia 5M and less with the larger models", () => {
        expect(sweepRatings("maia3", 1700)).toEqual([1400, 1500, 1600, 1700, 1800, 1900, 2000]);
        expect(sweepRatings("maia3-79m", 1700)).toEqual([1500, 1700, 1900]);
        expect(sweepRatings("dsc-79m", 1450)).toEqual([1250, 1350, 1450, 1550, 1650]);
        // Maia is only fitted inside its range.
        expect(sweepRatings("maia3", 2600)).toEqual([2300, 2400, 2500, 2600]);
    });

    it("finds the engine of each model, Onyx's own first", () => {
        const engine = (id: string, path: string, kind?: HumanModel): LocalEngine => ({
            type: "local",
            id,
            name: id,
            version: "",
            path,
            args: [],
            ...(kind ? { managed: { provider: "onyx", kind, version: "0.1.0" } } : {}),
        });
        const engines = [
            engine("hand-dsc", "G:/engines/dsc-79m.exe"),
            engine("fen", "G:/engines/dsc-79m-fen.exe"),
            engine("maia", "C:/onyx/managed/maia3/.venv/Scripts/maia3-5m.exe", "maia3"),
            engine("dsc", "C:/onyx/managed/maia3/.venv/Scripts/dsc-79m.exe", "dsc-79m"),
        ];
        const found = humanModelEngines(engines);
        expect(found.get("maia3")?.id).toBe("maia");
        expect(found.get("dsc-79m")?.id).toBe("dsc");
        expect(found.has("maia3-79m")).toBe(false);
        expect(
            humanModelEngines([engine("hand-dsc", "G:/engines/dsc-79m.exe")]).get("dsc-79m")?.id,
        ).toBe("hand-dsc");
    });
});

function profile(change: Partial<TwinProfile> = {}): TwinProfile {
    return {
        key: "blitz",
        games: 100,
        white: 50,
        black: 50,
        rating: 1045,
        platform: "chesscom",
        books: { white: [], black: [] },
        play: { elo: 1045, aggression: 0, simplification: 0, temperature: 1 },
        origin: "default",
        evaluations: [],
        ...change,
    };
}

describe("how a profile plays", () => {
    it("follows the level at its default", () => {
        expect(resolvePlay(profile(), all)).toMatchObject({
            model: "maia3-79m",
            elo: 1725,
            automatic: true,
        });
        expect(resolvePlay(profile(), basic)).toMatchObject({ model: "maia3", elo: 1725 });
        expect(resolvePlay(profile({ rating: 1800 }), all)).toMatchObject({
            model: "dsc-79m",
            elo: 1800,
        });
    });

    it("keeps a fitted profile's model, and falls back to Maia 5M when it is gone", () => {
        const fitted = profile({
            origin: "fitted",
            play: {
                elo: 1550,
                aggression: 0,
                simplification: 0,
                temperature: 0.8,
                model: "dsc-79m",
            },
        });
        expect(resolvePlay(fitted, all)).toMatchObject({
            model: "dsc-79m",
            elo: 1550,
            temperature: 0.8,
            fallback: false,
        });
        expect(resolvePlay(fitted, basic)).toMatchObject({
            model: "maia3",
            elo: 1725,
            fallback: true,
        });
        // A twin of before v2 has no model: Maia 5M, as it always played.
        const old = profile({ origin: "fitted", play: { ...fitted.play, model: undefined } });
        expect(resolvePlay(old, all)).toMatchObject({ model: "maia3", elo: 1550 });
    });

    it("uses the most common rhythm for the general profile", () => {
        const games = [
            { timeControlCategory: "blitz" as const },
            { timeControlCategory: "rapid" as const },
            { timeControlCategory: "blitz" as const },
        ];
        expect(rhythmOfProfile("general", games)).toBe("blitz");
        expect(rhythmOfProfile("rapid", games)).toBe("rapid");
        expect(rhythmOfProfile("general", [])).toBeNull();
    });

    it("keeps the autotune's rating and variability, no style, and the latest strips", () => {
        const measurement = {
            elo: 1800,
            temperature: 0.8,
            weightsAggression: 0,
            weightsSimplification: 0,
            testPositions: 120,
            maia: { logLikelihood: -1.4, top: 0.5, top3: 0.8 },
            styled: { logLikelihood: -1.35, top: 0.52, top3: 0.82 },
            improves: true,
            aggression: { played: 0, expected: 0, delta: 0, stdError: 0.1 },
            simplification: { played: 0, expected: 0, delta: 0, stdError: 0.1 },
            eloFits: [],
            strips: [
                { game: 3, ranks: "1x" },
                { game: 0, ranks: "12" },
            ],
        } as unknown as PlayerStyleMeasurement;
        const evaluation = evaluationOf(
            "autotune",
            measurement,
            1725,
            { ...resolvePlay(profile(), all), aggression: 0.5 },
            ["2026-11-30", null, null, "2026-11-01"],
        );
        expect(evaluation.play).toEqual({
            elo: 1800,
            aggression: 0,
            simplification: 0,
            temperature: 0.8,
            model: "maia3-79m",
        });
        // Oldest first.
        expect(evaluation.strips).toEqual([
            { day: "2026-11-01", ranks: "1x" },
            { day: "2026-11-30", ranks: "12" },
        ]);
    });
});
