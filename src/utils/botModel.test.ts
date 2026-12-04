import { describe, expect, it } from "vitest";
import { resolveBotModel } from "./botModel";
import { botModelRating, dscBotRating } from "./botModelScale";
import type { LocalEngine } from "./engines";
import {
    buildHumanBotEngineSettings,
    buildHumanBotTraceHeaders,
    getHumanBotProfile,
} from "./humanBots";

function engine(id: string, path: string, kind?: "maia3" | "dsc-79m"): LocalEngine {
    return {
        type: "local",
        id,
        name: id,
        version: "1",
        path,
        args: [],
        ...(kind ? { managed: { provider: "onyx", kind, version: "0.1.0" } } : {}),
    } as LocalEngine;
}

const maia = engine("maia", "C:/onyx/managed/maia3/.venv/Scripts/maia3-5m.exe", "maia3");
const dsc = engine("dsc", "C:/onyx/managed/maia3/.venv/Scripts/dsc-79m.exe", "dsc-79m");
const handMaia = engine("hand", "G:/engines/maia3-5m.exe");

describe("the human model of a catalog bot", () => {
    it("plays with DSC when it is installed, unless Maia is fixed", () => {
        expect(resolveBotModel([maia, dsc], "auto")).toMatchObject({
            model: "dsc-79m",
            engine: { id: "dsc" },
            automatic: true,
        });
        expect(resolveBotModel([maia, dsc], "maia3")).toMatchObject({
            model: "maia3",
            engine: { id: "maia" },
            automatic: false,
        });
        expect(resolveBotModel([maia], "auto")).toMatchObject({ model: "maia3", automatic: true });
        expect(resolveBotModel([], "auto")).toBeNull();
    });

    it("keeps the Maia chosen for the game and says when a fixed DSC is missing", () => {
        expect(resolveBotModel([maia, handMaia], "auto", handMaia)?.engine.id).toBe("hand");
        // A DSC chosen as "the Maia" does not count as one.
        expect(resolveBotModel([maia], "auto", dsc)?.engine.id).toBe("maia");
        expect(resolveBotModel([maia], "dsc-79m")).toMatchObject({
            model: "maia3",
            fallback: true,
        });
    });

    it("asks DSC for the rating calibrated for each level", () => {
        // Inside the table, between its points and flat outside.
        const low = dscBotRating(800);
        expect(dscBotRating(400)).toBe(low);
        expect(dscBotRating(1400)).toBeGreaterThan(dscBotRating(1200));
        expect(dscBotRating(1400)).toBeLessThan(dscBotRating(1600));
        // Above 2800 DSC stays at its top rating; the filter does the rest.
        expect(dscBotRating(3000)).toBe(dscBotRating(2800));
        expect(botModelRating("maia3", 1730)).toBe(1730);
    });

    it("sets DSC's options on the scale it was calibrated on", () => {
        const profile = getHumanBotProfile("elo-2000");
        const settings = buildHumanBotEngineSettings(profile, 1500, [], "dsc-79m");
        const value = (name: string) => settings.find((setting) => setting.name === name)?.value;
        expect(value("SelfElo")).toBe(dscBotRating(profile.elo));
        expect(value("Elo")).toBe(dscBotRating(profile.elo));
        expect(value("OppoElo")).toBe(1500);
        expect(value("RatingSystem")).toBe("lichess");
        expect(value("TimeControl")).toBe("blitz");
        const plain = buildHumanBotEngineSettings(profile, 1500);
        expect(plain.find((setting) => setting.name === "SelfElo")?.value).toBe(profile.elo);
        expect(plain.some((setting) => setting.name === "RatingSystem")).toBe(false);
    });

    it("tags the game with the model that played", () => {
        const profile = getHumanBotProfile("elo-2000");
        expect(
            buildHumanBotTraceHeaders(profile, "White", true, "1", "dsc-79m").WhiteBotModel,
        ).toBe("dsc-79m");
        expect(buildHumanBotTraceHeaders(profile, "White").WhiteBotModel).toBe("maia3");
    });
});
