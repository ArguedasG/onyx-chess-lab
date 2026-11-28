import { describe, expect, it } from "vitest";
import {
    buildSolutionTree,
    describeTacticsSolution,
    getPreparedSolutionLine,
} from "./tacticsSolution";

describe("tactics solution reveal", () => {
    it("uses the first non-empty prepared line as the principal solution", () => {
        expect(getPreparedSolutionLine([[], ["e2e4", "e7e5"], ["d2d4"]])).toEqual(["e2e4", "e7e5"]);
        expect(getPreparedSolutionLine([[]])).toBeNull();
    });

    it("formats a prepared UCI line as SAN from the exercise position", () => {
        expect(
            describeTacticsSolution("rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1", [
                "e2e4",
                "e7e5",
                "g1f3",
            ]).sanMoves,
        ).toEqual(["e4", "e5", "Nf3"]);
    });

    it("keeps engine SAN when it describes the complete line", () => {
        expect(describeTacticsSolution("invalid", ["a2a4"], ["a4"]).sanMoves).toEqual(["a4"]);
    });

    it("builds the replay tree as a mainline from the start, stopping at an illegal move", () => {
        const tree = buildSolutionTree(
            "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
            ["e2e4", "e7e5", "e4e5", "g1f3"],
            "black",
        );
        expect(tree.position).toEqual([]);
        expect(tree.headers.orientation).toBe("black");
        const sans: (string | null)[] = [];
        let node = tree.root;
        while (node.children[0]) {
            expect(node.children).toHaveLength(1);
            node = node.children[0];
            sans.push(node.san);
        }
        expect(sans).toEqual(["e4", "e5"]);
        expect(node.halfMoves).toBe(2);
    });
});
