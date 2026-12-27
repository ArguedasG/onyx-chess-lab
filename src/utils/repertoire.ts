import { queryPositionMoves } from "./db";
import { getNodeAtPath, type TreeNode, treeIterator } from "./treeReducer";
import { TreeStoreState } from "@/state/store/tree";
import { memoize } from "proxy-memoize";

export type PositionMove = {
    san: string;
    games: number;
    totalGames: number;
    frequency: number;
    white: number;
    draw: number;
    black: number;
    inRepertoire: boolean;
    coverage: number;
    childIndex: number;
};

/** The positions the coverage reads: every reply of the opponent, the main move of the user. */
function coverageFens(startNode: TreeNode, userParity: number): string[] {
    const fens = new Set<string>();
    const pending = [startNode];
    for (const node of pending) {
        fens.add(node.fen);
        pending.push(
            ...(node.halfMoves % 2 === userParity ? node.children.slice(0, 1) : node.children),
        );
    }
    return [...fens];
}

export async function computeTreeCoverage(
    root: TreeNode,
    userColor: "white" | "black",
    dbPath: string,
    minGames: number,
    startPath: number[] = [],
    signal?: AbortSignal,
    owner = `coverage:${crypto.randomUUID()}`,
): Promise<{
    coverageMap: Map<string, number>;
    gamesMap: Map<string, number>;
    missingGamesMap: Map<string, number>;
}> {
    const userParity = userColor === "white" ? 0 : 1;
    const coverageMap = new Map<string, number>();
    const gamesMap = new Map<string, number>();
    const missingGamesMap = new Map<string, number>();
    const fenCoverageCache = new Map<string, number>();
    const fenMissingCache = new Map<string, number>();

    const startNode = getNodeAtPath(root, startPath);
    const fens = coverageFens(startNode, userParity);
    const openings = await queryPositionMoves(dbPath, fens, owner, signal, true);
    const dbMoves = new Map(
        fens.map((fen, i) => {
            const played = openings[i].map((op) => ({
                move: op.move,
                games: op.white + op.draw + op.black + (op.unknown ?? 0),
            }));
            return [
                fen,
                {
                    // Games that end here ("*") count in the total, not as a move.
                    moves: played.filter((op) => op.move !== "*"),
                    total: played.reduce((acc, op) => acc + op.games, 0),
                },
            ];
        }),
    );

    function compute(node: TreeNode, path: number[]): number {
        const pathKey = path.join(",");

        // A line that ends in a position another line goes on from is as covered as that one.
        const transposition = fenCoverageCache.get(node.fen);
        if (node.children.length === 0 && transposition !== undefined) {
            coverageMap.set(pathKey, transposition);
            gamesMap.set(pathKey, dbMoves.get(node.fen)!.total);
            missingGamesMap.set(pathKey, fenMissingCache.get(node.fen) ?? 0);
            return transposition;
        }

        const { coverage, missing } = computeNode(node, path);
        coverageMap.set(pathKey, coverage);
        gamesMap.set(pathKey, dbMoves.get(node.fen)!.total);
        missingGamesMap.set(pathKey, missing);
        fenMissingCache.set(node.fen, missing);
        if (node.children.length > 0 && transposition === undefined) {
            fenCoverageCache.set(node.fen, coverage);
        }
        return coverage;
    }

    function computeNode(node: TreeNode, path: number[]): { coverage: number; missing: number } {
        const { moves, total } = dbMoves.get(node.fen)!;
        if (total < minGames) return { coverage: 1, missing: 0 };

        if (node.halfMoves % 2 === userParity) {
            if (node.children.length === 0) return { coverage: 0, missing: total };
            return { coverage: compute(node.children[0], [...path, 0]), missing: 0 };
        }

        const significantMoves = moves.filter((m) => m.games >= minGames);
        if (node.children.length === 0) {
            return {
                coverage: Math.min(minGames / total, 1),
                missing: significantMoves.reduce((max, m) => Math.max(max, m.games), 0),
            };
        }
        const significantTotal = significantMoves.reduce((acc, m) => acc + m.games, 0);
        if (significantTotal === 0) return { coverage: 1, missing: 0 };

        let coverage = 0;
        let missing = 0;
        for (const { move, games } of significantMoves) {
            const childIdx = node.children.findIndex((c) => c.san === move);
            if (childIdx === -1) {
                missing = Math.max(missing, games);
            } else {
                coverage +=
                    (games / significantTotal) *
                    compute(node.children[childIdx], [...path, childIdx]);
            }
        }
        // The shares may add up to 0.999…, which would look like a gap.
        return { coverage: coverage > 1 - 1e-9 ? 1 : coverage, missing };
    }

    compute(startNode, startPath);
    return { coverageMap, gamesMap, missingGamesMap };
}

/** The first gap after the position at `startPath` (not that position itself). */
export function findNextGap(
    root: TreeNode,
    startPath: number[],
    userColor: "white" | "black",
    coverageMap: Map<string, number>,
    gamesMap: Map<string, number>,
    minGames: number,
): number[] | null {
    const userParity = userColor === "white" ? 0 : 1;
    const startNode = getNodeAtPath(root, startPath);

    function findNextInSubtree(node: TreeNode, path: number[]): number[] | null {
        const pathKey = path.join(",");
        const coverage = coverageMap.get(pathKey) ?? 0;
        const games = gamesMap.get(pathKey) ?? 0;

        if (coverage >= 1 || games < minGames) {
            return null;
        }

        const isUserTurn = node.halfMoves % 2 === userParity;

        for (let i = 0; i < node.children.length; i++) {
            const result = findNextInSubtree(node.children[i], [...path, i]);
            if (result) return result;
        }

        if (path.length === startPath.length) return null;
        return !isUserTurn || node.children.length === 0 ? path : null;
    }

    return findNextInSubtree(startNode, startPath);
}

/** The gap that comes up in most games, from the position at `startPath` on, itself included. */
export function findBiggestGap(
    root: TreeNode,
    userColor: "white" | "black",
    coverageMap: Map<string, number>,
    gamesMap: Map<string, number>,
    missingGamesMap: Map<string, number>,
    minGames: number,
    startPath: number[] = [],
): number[] | null {
    const userParity = userColor === "white" ? 0 : 1;
    const startNode = getNodeAtPath(root, startPath);

    let maxMissing = -1;
    let bestPath: number[] | null = null;

    function traverse(node: TreeNode, path: number[]): boolean {
        const pathKey = path.join(",");
        const coverage = coverageMap.get(pathKey) ?? 0;
        const games = gamesMap.get(pathKey) ?? 0;
        const missing = missingGamesMap.get(pathKey) ?? 0;

        if (coverage >= 1 || games < minGames) {
            return false;
        }

        const isUserTurn = node.halfMoves % 2 === userParity;

        let childHasGap = false;
        for (let i = 0; i < node.children.length; i++) {
            const hasGap = traverse(node.children[i], [...path, i]);
            if (hasGap) {
                childHasGap = true;
            }
        }

        const isGap = isUserTurn ? node.children.length === 0 : !childHasGap;
        if (isGap) {
            if (missing > maxMissing) {
                maxMissing = missing;
                bestPath = path;
            } else if (missing === maxMissing && bestPath !== null) {
                if (path.length < bestPath.length) {
                    bestPath = path;
                }
            }
        }

        return true;
    }

    traverse(startNode, startPath);
    return bestPath;
}

function getTreeStats(root: TreeNode) {
    const iterator = treeIterator(root);
    const tree = Array.from(iterator);
    const total = tree.length - 1;
    const leafs = tree.filter((item) => item.node.children.length === 0).length;
    const depth = tree.reduce((acc, item) => {
        if (item.position.length > acc) {
            return item.position.length;
        }
        return acc;
    }, 0);
    return { total, leafs, depth };
}

export const getStats = memoize((store: TreeStoreState) => getTreeStats(store.root));
