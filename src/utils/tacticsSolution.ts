import { parseUci } from "chessops";
import { makeFen } from "chessops/fen";
import { makeSan } from "chessops/san";
import { positionFromFen } from "./chessops";
import { createNode, defaultTree, type TreeState } from "./treeReducer";

export type TacticsSolutionLine = {
    uciMoves: string[];
    sanMoves: string[];
};

export function getPreparedSolutionLine(lines: string[][]): string[] | null {
    return lines.find((line) => line.length > 0) ?? null;
}

export function describeTacticsSolution(
    fen: string,
    uciMoves: string[],
    engineSanMoves: string[] = [],
): TacticsSolutionLine {
    if (engineSanMoves.length === uciMoves.length) {
        return { uciMoves: [...uciMoves], sanMoves: [...engineSanMoves] };
    }

    const [position] = positionFromFen(fen);
    if (!position) return { uciMoves: [...uciMoves], sanMoves: [...uciMoves] };

    const sanMoves: string[] = [];
    for (const uci of uciMoves) {
        const move = parseUci(uci);
        if (!move || !position.isLegal(move)) {
            sanMoves.push(uci);
            continue;
        }
        sanMoves.push(makeSan(position, move));
        position.play(move);
    }
    return { uciMoves: [...uciMoves], sanMoves };
}

/**
 * A tree holding the whole solution as its mainline, positioned at the start, so the replay can
 * step through it with plain navigation and no move sounds while it is built. Stops at the first
 * illegal move.
 */
export function buildSolutionTree(
    fen: string,
    uciMoves: string[],
    orientation: "white" | "black",
): TreeState {
    const tree = defaultTree(fen);
    tree.headers.orientation = orientation;
    const [position] = positionFromFen(fen);
    if (!position) return tree;
    let node = tree.root;
    for (const uci of uciMoves) {
        const move = parseUci(uci);
        if (!move || !position.isLegal(move)) break;
        const san = makeSan(position, move);
        position.play(move);
        const child = createNode({
            fen: makeFen(position.toSetup()),
            move,
            san,
            halfMoves: node.halfMoves + 1,
        });
        node.children.push(child);
        node = child;
    }
    return tree;
}
