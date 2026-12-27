import { beforeEach, describe, expect, it, vi } from "vitest";
import { type Opening, queryPositionMoves } from "@/utils/db";
import { positionFromFen } from "./chessops";
import { computeTreeCoverage, findBiggestGap, findNextGap } from "./repertoire";
import { BLACK_STARTS_D4, BLACK_STARTS_E4, WHITE_STARTS } from "./repertoireStarts";
import type { TreeNode } from "./treeReducer";
import { INITIAL_FEN } from "chessops/fen";
import { parseSan } from "chessops/san";

vi.mock("@/utils/db", () => ({ queryPositionMoves: vi.fn() }));

const op = (move: string, games: number, unknown = 0): Opening => ({
    move,
    white: games - unknown,
    draw: 0,
    black: 0,
    unknown,
});

const node = (fen: string, halfMoves: number, san: string | null, children: TreeNode[] = []) =>
    ({ fen, halfMoves, san, children }) as TreeNode;

const database: Record<string, Opening[]> = {
    start: [op("e4", 1000)],
    "after e4": [op("e5", 600), op("c5", 300, 50), op("h5", 10), op("*", 5)],
    "after e5": [op("Nf3", 500)],
    "after Nf3": [op("Nc6", 20)],
};

describe("computeTreeCoverage", () => {
    beforeEach(() => {
        vi.mocked(queryPositionMoves).mockReset();
        vi.mocked(queryPositionMoves).mockImplementation(async (_db, fens) =>
            fens.map((fen) => database[fen] ?? []),
        );
    });

    const tree = node("start", 0, null, [
        node("after e4", 1, "e4", [
            node("after e5", 2, "e5", [
                node("after Nf3", 3, "Nf3"),
                // A second choice of the user does not count for the coverage.
                node("after Nc3", 3, "Nc3"),
            ]),
        ]),
        node("after d4", 1, "d4"),
    ]);

    it("asks for every position it needs in one request", async () => {
        await computeTreeCoverage(tree, "white", "games.db3", 50);
        expect(queryPositionMoves).toHaveBeenCalledTimes(1);
        const [database_, fens, , , background] = vi.mocked(queryPositionMoves).mock.calls[0];
        expect(database_).toBe("games.db3");
        expect(fens).toEqual(["start", "after e4", "after e5", "after Nf3"]);
        expect(background).toBe(true);
    });

    it("weighs the replies by their games and finds the missing one", async () => {
        const { coverageMap, gamesMap, missingGamesMap } = await computeTreeCoverage(
            tree,
            "white",
            "games.db3",
            50,
        );
        // e5 (600 of the 900 games of the replies worth preparing) is covered; c5 is not.
        expect(coverageMap.get("0")).toBeCloseTo(2 / 3);
        expect(coverageMap.get("0,0,0")).toBe(1);
        expect(gamesMap.get("0")).toBe(915);
        expect(missingGamesMap.get("0")).toBe(300);
        expect(findNextGap(tree, [], "white", coverageMap, gamesMap, 50)).toEqual([0]);
        expect(findBiggestGap(tree, "white", coverageMap, gamesMap, missingGamesMap, 50)).toEqual([
            0,
        ]);
    });

    it("does not call complete a line that ends at the start of the repertoire", async () => {
        // A quick start: the line and the start of the repertoire end in the same position.
        const line = node("start", 0, null, [node("after e4", 1, "e4")]);
        const maps = await computeTreeCoverage(line, "white", "games.db3", 50, [0]);
        const { coverageMap, gamesMap, missingGamesMap } = maps;
        // The board is already there: the next one is looked for further on.
        expect(findNextGap(line, [0], "white", coverageMap, gamesMap, 50)).toBeNull();
        expect(
            findBiggestGap(line, "white", coverageMap, gamesMap, missingGamesMap, 50, [0]),
        ).toEqual([0]);
    });

    it("finds no gap when every reply worth preparing is covered", async () => {
        // These shares add up to 0.9999999999999999.
        const replies = ["a6", "b6", "c6", "d6", "e6", "f6", "g6"];
        database["all replies"] = replies.map((san, i) => op(san, 101 + 4 * i));
        const covered = node(
            "all replies",
            1,
            "e4",
            replies.map((san) => node(`after ${san}`, 2, san)),
        );
        const line = node("start", 0, null, [covered]);
        const maps = await computeTreeCoverage(line, "white", "games.db3", 50, [0]);
        expect(maps.coverageMap.get("0")).toBe(1);
        const { coverageMap, gamesMap, missingGamesMap } = maps;
        expect(findNextGap(line, [], "white", coverageMap, gamesMap, 50)).toBeNull();
        expect(
            findBiggestGap(line, "white", coverageMap, gamesMap, missingGamesMap, 50, [0]),
        ).toBeNull();
    });

    it("ends when a line comes back to one of its own positions", async () => {
        const loop = node("start", 0, null, [
            node("after e4", 1, "e4", [node("after e5", 2, "e5", [node("after e4", 3, "Nf3")])]),
        ]);
        const { coverageMap } = await computeTreeCoverage(loop, "white", "games.db3", 50);
        expect(coverageMap.has("0,0,0")).toBe(true);
    });
});

describe("quick starts", () => {
    it.each([...WHITE_STARTS, ...BLACK_STARTS_E4, ...BLACK_STARTS_D4])(
        "$name can be played",
        ({ moves }) => {
            const [position] = positionFromFen(INITIAL_FEN);
            for (const san of moves.split(" ")) {
                const move = parseSan(position!, san);
                expect(move).toBeDefined();
                position!.play(move!);
            }
        },
    );
});
