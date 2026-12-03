import { beforeEach, describe, expect, it, vi } from "vitest";
import { commands } from "@/bindings";
import type { LocalEngine } from "@/utils/engines";
import { MaiaSampler } from "./engines";

vi.mock("@/bindings", () => ({
    commands: {
        engineMovePolicy: vi.fn(),
        sampleEngineMoves: vi.fn(),
        cancelAnalysis: vi.fn(),
        closeEngineSampler: vi.fn(),
    },
}));

const maia = { type: "local", id: "maia", name: "Maia 3 5M", path: "maia3-5m.exe" } as LocalEngine;
const START = "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1";

describe("MaiaSampler", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reads Maia's probabilities in one query when the engine reports them", async () => {
        vi.mocked(commands.engineMovePolicy).mockResolvedValue({
            status: "ok",
            data: [
                [
                    { uci: "e2e4", probability: 0.6 },
                    { uci: "d2d4", probability: 0.4 },
                ],
            ],
        });
        const sampler = new MaiaSampler(maia, 1500, "test");
        const [moves] = await sampler.frequencies([START]);

        expect(moves).toEqual([
            { uci: "e2e4", count: 60 },
            { uci: "d2d4", count: 40 },
        ]);
        expect(sampler.basis).toBe("maiaPolicy");
        expect(commands.sampleEngineMoves).not.toHaveBeenCalled();
    });

    it("samples when the engine cannot report them, and does not ask again", async () => {
        vi.mocked(commands.engineMovePolicy).mockResolvedValue({ status: "ok", data: null });
        vi.mocked(commands.sampleEngineMoves).mockImplementation(async (_id, _e, _a, fens) => ({
            status: "ok",
            data: fens.map(() => [{ uci: "e2e4", count: 16 }]),
        }));
        const sampler = new MaiaSampler(maia, 1500, "test");
        const [moves] = await sampler.frequencies([START]);
        await sampler.frequencies(["rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1"]);

        expect(moves).toEqual([{ uci: "e2e4", count: 16 }]);
        expect(sampler.basis).toBe("maia");
        expect(commands.engineMovePolicy).toHaveBeenCalledTimes(1);
        expect(commands.sampleEngineMoves).toHaveBeenCalledTimes(2);
    });
});
