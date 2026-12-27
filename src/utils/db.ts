import { resolve } from "@tauri-apps/api/path";
import { readDir } from "@tauri-apps/plugin-fs";
import useSWR from "swr";
import {
    commands,
    type DatabaseInfo,
    type GameQuery,
    type NormalizedGame,
    type Player,
    type PlayerQuery,
    type QueryResponse,
} from "@/bindings";
import type { LocalOptions } from "@/components/panels/database/DatabasePanel";
import { getDatabasesDir } from "@/utils/directories";
import {
    type DatabaseCatalogEntry,
    type PuzzleCatalogEntry,
    loadDatabaseCatalog,
    loadPuzzleDatabaseCatalog,
} from "@/utils/catalog";
import { CATALOG_SWR_OPTIONS } from "@/utils/http";
import { unwrap } from "./unwrap";

export type SuccessDatabaseInfo = Extract<DatabaseInfo, { type: "success" }>;

export type Sides = "WhiteBlack" | "BlackWhite" | "Any";

export interface CompleteGame {
    game: NormalizedGame;
    currentMove: number[];
}

export type Speed =
    | "UltraBullet"
    | "Bullet"
    | "Blitz"
    | "Rapid"
    | "Classical"
    | "Correspondence"
    | "Unknown";

/**
 * Position requests are cancelled when their owning tab unmounts or a newer
 * request supersedes them. Those lifecycle cancellations must not be surfaced
 * as database failures when the tab is restored from the SWR cache.
 */
export function isTransientPositionError(error: unknown): boolean {
    if (error instanceof DOMException && error.name === "AbortError") return true;
    const message = error instanceof Error ? error.message : String(error ?? "");
    const normalized = message.toLowerCase();
    return (
        // The backend reports `Error::SearchCancelled` as "Search stopped" (src-tauri/src/error.rs).
        normalized.includes("search stopped") ||
        normalized.includes("search cancelled") ||
        normalized.includes("search preempted") ||
        // Tauri's HTTP plugin rejects aborted Lichess requests with these messages.
        normalized.includes("request cancelled") ||
        normalized.includes("request canceled") ||
        normalized.includes("operation was aborted") ||
        normalized.includes("aborterror")
    );
}

function normalizeRange(range?: [number, number] | null): [number, number] | undefined {
    if (!range || range[1] - range[0] === 3000) {
        return undefined;
    }
    return range;
}

export async function query_games(
    db: string,
    query: GameQuery,
): Promise<QueryResponse<NormalizedGame[]>> {
    return unwrap(
        await commands.getGames(db, {
            player1: query.player1,
            range1: normalizeRange(query.range1),
            player2: query.player2,
            range2: normalizeRange(query.range2),
            tournament_id: query.tournament_id,
            sides: query.sides,
            outcome: query.outcome,
            start_date: query.start_date,
            end_date: query.end_date,
            position: null,
            options: {
                skipCount: query.options?.skipCount ?? false,
                page: query.options?.page,
                pageSize: query.options?.pageSize,
                sort: query.options?.sort || "id",
                direction: query.options?.direction || "desc",
            },
        }),
    );
}

export async function query_players(
    db: string,
    query: PlayerQuery,
): Promise<QueryResponse<Player[]>> {
    return unwrap(
        await commands.getPlayers(db, {
            options: {
                skipCount: query.options.skipCount || false,
                page: query.options.page,
                pageSize: query.options.pageSize,
                sort: query.options.sort,
                direction: query.options.direction,
            },
            name: query.name,
            range: normalizeRange(query.range),
        }),
    );
}

export async function getDatabases(): Promise<DatabaseInfo[]> {
    const dbDir = await getDatabasesDir();
    const files = await readDir(dbDir);
    const dbs = files.filter((file) => file.name?.endsWith(".db3"));
    return (await Promise.allSettled(dbs.map((db) => getDatabase(db.name))))
        .filter((r) => r.status === "fulfilled")
        .map((r) => (r as PromiseFulfilledResult<DatabaseInfo>).value);
}

async function getDatabase(name: string): Promise<DatabaseInfo> {
    const dbDir = await getDatabasesDir();
    const path = await resolve(dbDir, name);
    const res = await commands.getDbInfo(path);
    if (res.status === "ok") {
        return {
            type: "success",
            ...res.data,
            file: path,
        };
    }
    return {
        type: "error",
        filename: path,
        file: path,
        error: res.error,
        indexed: false,
    };
}

export function useDefaultDatabases(opened: boolean) {
    const { data, error, isLoading, mutate } = useSWR(
        opened ? "default-dbs" : null,
        () => loadDatabaseCatalog<DatabaseCatalogEntry>(),
        CATALOG_SWR_OPTIONS,
    );
    return {
        defaultDatabases: data,
        // A failed background refresh keeps the list already shown.
        error: data ? undefined : error,
        isLoading,
        retry: () => mutate(),
    };
}

export async function getDefaultPuzzleDatabases(): Promise<PuzzleCatalogEntry[]> {
    return loadPuzzleDatabaseCatalog<PuzzleCatalogEntry>();
}

export interface Opening {
    move: string;
    white: number;
    black: number;
    draw: number;
    unknown?: number;
}

export async function getTournamentGames(file: string, id: number) {
    return await query_games(file, {
        options: {
            direction: "asc",
            sort: "id",
            skipCount: true,
        },
        tournament_id: id,
    });
}

/**
 * Runs a position search of `tab`, cancelling it with `signal`. A background search gives way to
 * the interactive ones: the backend stops it and it is asked again.
 */
async function runPositionSearch<T>(
    tab: string,
    signal: AbortSignal | undefined,
    background: boolean,
    search: () => Promise<{ status: "ok"; data: T } | { status: "error"; error: string }>,
): Promise<T> {
    signal?.throwIfAborted();
    const cancel = () => {
        void commands.cancelPositionSearch(tab);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
        while (true) {
            signal?.throwIfAborted();
            const res = await search();
            signal?.throwIfAborted();
            if (res.status === "ok") return res.data;
            if (res.error === "Search preempted" && background && signal) {
                await new Promise<void>((resolve, reject) => {
                    const abort = () => {
                        clearTimeout(timer);
                        reject(signal.reason);
                    };
                    const timer = setTimeout(() => {
                        signal.removeEventListener("abort", abort);
                        resolve();
                    }, 150);
                    signal.addEventListener("abort", abort, { once: true });
                    if (signal.aborted) abort();
                });
                continue;
            }
            throw new Error(res.error);
        }
    } finally {
        signal?.removeEventListener("abort", cancel);
    }
}

export async function queryPosition(
    options: LocalOptions,
    tab: string,
    signal?: AbortSignal,
    background = false,
) {
    const eloRange: [number, number] | undefined =
        options.elo_min != null || options.elo_max != null
            ? [
                  Math.min(options.elo_min ?? 1, options.elo_max ?? 32767),
                  Math.max(options.elo_min ?? 1, options.elo_max ?? 32767),
              ]
            : undefined;
    return runPositionSearch(tab, signal, background, () =>
        commands.queryPosition(
            options.path!,
            {
                player1: options.color === "white" ? options.player : undefined,
                player2: options.color === "black" ? options.player : undefined,
                any_player: options.color === "any" ? options.player : undefined,
                range1: eloRange,
                range2: eloRange,
                position: {
                    fen: options.fen,
                    type_: options.type,
                    ...(options.type === "partial" && options.pattern
                        ? {
                              empty: options.pattern.empty,
                              turn: options.pattern.turn,
                              exact_material: options.pattern.exactMaterial,
                          }
                        : {}),
                },
                start_date: options.start_date,
                end_date: options.end_date,
                wanted_result: options.result,
                weak_games: options.weak ?? undefined,
            },
            tab,
            background,
        ),
    );
}

/** Positions per request; the backend accepts up to 2000. */
const MOVES_BATCH = 1000;

/**
 * The moves played in `database` from each of `fens`, in the same order ("*" are the games that
 * end there). Reads the database once for all of them, and remembers the positions it has read.
 */
export async function queryPositionMoves(
    database: string,
    fens: string[],
    tab: string,
    signal?: AbortSignal,
    background = false,
): Promise<Opening[][]> {
    const moves: Opening[][] = [];
    for (let i = 0; i < fens.length; i += MOVES_BATCH) {
        const batch = fens.slice(i, i + MOVES_BATCH);
        moves.push(
            ...(await runPositionSearch(tab, signal, background, () =>
                commands.queryPositionMoves(database, batch, tab, background),
            )),
        );
    }
    return moves;
}
