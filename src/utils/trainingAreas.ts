import i18n from "i18next";
import { z } from "zod";
import { getMainLine, parsePGN } from "@/utils/chess";
import { positionFromFen } from "@/utils/chessops";
import { normalizePgnLineEndings } from "@/utils/pgnText";
import { getGameName } from "@/utils/treeReducer";

export const TRAINING_AREAS_SCHEMA_VERSION = 12;
const TACTICS_ACCEPTANCE_THRESHOLD_CP = 30;

const timestamp = () => new Date().toISOString();

export const trainingObjectiveSchema = z.enum(["win", "draw", "loss", "unknown"]);
export type TrainingObjective = z.infer<typeof trainingObjectiveSchema>;

export const endgameStudentColorSchema = z.enum(["white", "black"]);
export type EndgameStudentColor = z.infer<typeof endgameStudentColorSchema>;

export const endgameOutcomeGuessSchema = z.enum(["white", "black", "draw"]);
export type EndgameOutcomeGuess = z.infer<typeof endgameOutcomeGuessSchema>;

const sourceSchema = z.object({
    label: z.string().optional(),
    pgn: z.string().optional(),
    study: z
        .object({
            studyId: z.string(),
            chapterId: z.string(),
            path: z.array(z.number().int().nonnegative()),
        })
        .optional(),
    playerAnalysis: z
        .object({
            databasePath: z.string(),
            gameId: z.number().int(),
            ply: z.number().int().nonnegative(),
            cpLoss: z.number().nonnegative(),
            classification: z.enum(["inaccuracy", "mistake", "blunder"]),
            mode: z.enum(["improveDecision", "punishError"]),
            fen: z.string(),
            sideToMove: z.enum(["white", "black"]),
            solution: z.array(z.string()),
        })
        .optional(),
});

const tacticsExerciseSchema = z.object({
    id: z.string(),
    title: z.string(),
    fen: z.string(),
    solutionMoves: z.array(z.string()),
    tags: z.array(z.string()),
    source: sourceSchema,
    createdAt: z.string(),
});
export type TacticsExercise = z.infer<typeof tacticsExerciseSchema>;

export const tacticsStartingActorSchema = z.enum(["student", "opponent"]);
export type TacticsStartingActor = z.infer<typeof tacticsStartingActorSchema>;

export const tacticsVariationPolicySchema = z.enum(["mainline", "opponentResponses", "all"]);
export type TacticsVariationPolicy = z.infer<typeof tacticsVariationPolicySchema>;

export const tacticsValidationModeSchema = z.enum(["auto", "prepared", "engine"]);
export type TacticsValidationMode = z.infer<typeof tacticsValidationModeSchema>;

const tacticsSourceSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("pgnFile"),
        path: z.string(),
        filename: z.string(),
        /** Exercises in the file: its records minus `skippedRecords`. */
        recordCount: z.number().int().nonnegative(),
        /** Records without moves (a course introduction), sorted; they are not exercises. */
        skippedRecords: z.array(z.number().int().nonnegative()).optional(),
    }),
    z.object({
        kind: z.literal("embedded"),
    }),
]);
export type TacticsSource = z.infer<typeof tacticsSourceSchema>;

const tacticsCycleSummarySchema = z.object({
    id: z.string(),
    number: z.number().int().positive(),
    exerciseCount: z.number().int().nonnegative(),
    completedCount: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    timeMs: z.number().nonnegative(),
    completedAt: z.string(),
});
export type TacticsCycleSummary = z.infer<typeof tacticsCycleSummarySchema>;

const tacticsActiveCycleSchema = z.object({
    number: z.number().int().positive(),
    queue: z.array(z.number().int().nonnegative()),
    position: z.number().int().nonnegative(),
    failedIndexes: z.array(z.number().int().nonnegative()),
    failures: z.number().int().nonnegative(),
    timeMs: z.number().nonnegative(),
});
export type TacticsActiveCycle = z.infer<typeof tacticsActiveCycleSchema>;

/**
 * Up to 0.29.x a finished Woodpecker cycle was saved again as the active one, so the shelf
 * showed "Next: 1" and each new visit recorded the same cycle once more. A cycle number that
 * already has a summary is never active, and only its first summary counts.
 */
export function repairTacticsCycles<
    T extends { activeCycle: TacticsActiveCycle | null; cycles: TacticsCycleSummary[] },
>(progress: T): T {
    const seen = new Set<number>();
    const cycles = progress.cycles.filter((cycle) => {
        if (seen.has(cycle.number)) return false;
        seen.add(cycle.number);
        return true;
    });
    const activeCycle =
        progress.activeCycle && seen.has(progress.activeCycle.number) ? null : progress.activeCycle;
    if (cycles.length === progress.cycles.length && activeCycle === progress.activeCycle) {
        return progress;
    }
    return { ...progress, cycles, activeCycle };
}

const tacticsSetProgressSchema = z
    .object({
        nextExerciseIndex: z.number().int().nonnegative(),
        autoAdvance: z.boolean(),
        activeCycle: tacticsActiveCycleSchema.nullable(),
        cycles: z.array(tacticsCycleSummarySchema),
    })
    .transform(repairTacticsCycles);
export type TacticsSetProgress = z.infer<typeof tacticsSetProgressSchema>;

const tacticsSetSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    exerciseIds: z.array(z.string()),
    source: tacticsSourceSchema.optional(),
    origin: z.enum(["bundled", "user"]),
    recommendedRating: z.object({
        min: z.number().int().nonnegative().nullable(),
        max: z.number().int().nonnegative().nullable(),
    }),
    progress: tacticsSetProgressSchema,
    /**
     * Course the set belongs to, e.g. a book split into one PGN per theme; `order` places the
     * theme inside it. Missing means a loose set.
     */
    course: z
        .object({
            name: z.string(),
            order: z.number().int().nonnegative(),
        })
        .optional(),
    config: z.object({
        acceptanceThresholdCp: z.number().nonnegative(),
        mode: z.enum(["guided", "woodpecker"]),
        startingActor: tacticsStartingActorSchema,
        variationPolicy: tacticsVariationPolicySchema,
        validationMode: tacticsValidationModeSchema,
        /** Per-exercise timer in sessions; missing means on, like the puzzle trainer. */
        exerciseTimer: z.boolean().optional(),
    }),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type TacticsSet = z.infer<typeof tacticsSetSchema>;

const tacticsAttemptSchema = z.object({
    id: z.string(),
    setId: z.string(),
    exerciseId: z.string(),
    playedMove: z.string().nullable(),
    outcome: z.enum(["correct", "incorrect", "unsupported"]),
    timeMs: z.number().nonnegative(),
    cycleNumber: z.number().int().positive().nullable().optional(),
    /** Visualization the attempt was made with (I-38); missing means the normal board. */
    variant: z.enum(["blind", "noPieces"]).optional(),
    createdAt: z.string(),
});
export type TacticsAttempt = z.infer<typeof tacticsAttemptSchema>;

const tacticsStateSchema = z.object({
    sets: z.record(tacticsSetSchema),
    exercises: z.record(tacticsExerciseSchema),
    attempts: z.array(tacticsAttemptSchema),
});
export type TacticsState = z.infer<typeof tacticsStateSchema>;

const openingMoveProgressSchema = z.object({
    attempts: z.number().int().nonnegative(),
    successes: z.number().int().nonnegative(),
    failures: z.number().int().nonnegative(),
    totalTimeMs: z.number().nonnegative(),
    lastAttemptAt: z.string(),
});
export type OpeningMoveProgress = z.infer<typeof openingMoveProgressSchema>;

const openingLineSessionSchema = z.object({
    attempts: z.number().int().nonnegative(),
    completions: z.number().int().nonnegative(),
    flawless: z.number().int().nonnegative(),
    totalTimeMs: z.number().nonnegative(),
    lastAttemptAt: z.string().optional(),
});
export type OpeningLineSession = z.infer<typeof openingLineSessionSchema>;

/** Serialized FSRS card for line-level spaced repetition (see `openingReview.ts`). */
const openingLineReviewSchema = z.object({
    due: z.string(),
    stability: z.number(),
    difficulty: z.number(),
    elapsed_days: z.number(),
    scheduled_days: z.number(),
    reps: z.number().int().nonnegative(),
    lapses: z.number().int().nonnegative(),
    state: z.number().int(),
    lastReview: z.string().optional(),
});
export type OpeningLineReview = z.infer<typeof openingLineReviewSchema>;

const openingLineSchema = z.object({
    id: z.string(),
    variantId: z.string(),
    name: z.string(),
    fen: z.string(),
    moves: z.array(z.string()),
    sourcePgn: z.string().optional(),
    path: z.array(z.number().int().nonnegative()),
    plyCount: z.number().int().nonnegative(),
    trainable: z.boolean(),
    sourceRecordIndex: z.number().int().nonnegative().nullable(),
    moveProgress: z.record(openingMoveProgressSchema),
    session: openingLineSessionSchema,
    /** When the line was completed in Learn mode; lines practiced before Learn existed count too. */
    learnedAt: z.string().optional(),
    review: openingLineReviewSchema.optional(),
});
export type OpeningLine = z.infer<typeof openingLineSchema>;

const openingVariantSchema = z.object({
    id: z.string(),
    repertoireId: z.string(),
    name: z.string(),
    lineIds: z.array(z.string()),
    sourceRecordIndex: z.number().int().nonnegative(),
    trainingRecordIndex: z.number().int().nonnegative(),
    /**
     * `reference`: informative material (strategy, endgames, exercises) to look at and analyze,
     * never trained, like model games.
     */
    contentType: z.enum(["theory", "modelGame", "reference"]),
    /** Informative sections imported together share this name (one record per section). */
    group: z.string().optional(),
    commentCount: z.number().int().nonnegative(),
    hasVariations: z.boolean(),
});
export type OpeningVariant = z.infer<typeof openingVariantSchema>;

const openingRepertoireSchema = z.object({
    imports: z
        .array(
            z.object({
                at: z.string(),
                source: z.string(),
                recordIndexes: z.array(z.number().int().nonnegative()),
                mode: z.enum(["theory", "modelGame"]),
                addedLines: z.number(),
                addedGames: z.number(),
            }),
        )
        .optional(),
    id: z.string(),
    name: z.string(),
    color: z.enum(["white", "black", "both"]),
    description: z.string(),
    path: z.string(),
    sourcePath: z.string(),
    recordCount: z.number().int().nonnegative(),
    variantIds: z.array(z.string()),
    acceptanceThresholdCp: z.number().nonnegative(),
    subvariationPolicy: z.enum(["mainline", "all"]),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type OpeningRepertoire = z.infer<typeof openingRepertoireSchema>;

const openingsStateSchema = z.object({
    repertoires: z.record(openingRepertoireSchema),
    variants: z.record(openingVariantSchema),
    lines: z.record(openingLineSchema),
    settings: z.object({
        askLineDifficulty: z.boolean(),
        evaluateOutsideRepertoire: z.boolean(),
        /** New lines per Learn session; defaults to `DEFAULT_OPENING_LEARN_BATCH`. */
        learnBatchSize: z.number().int().positive().optional(),
        /** Learn mode pause between automatic moves; defaults to `DEFAULT_OPENING_LEARN_MOVE_DELAY_MS`. */
        learnMoveDelayMs: z.number().int().nonnegative().optional(),
        /** Flawless recalls in a row that mark a line as learned; defaults to `DEFAULT_OPENING_LEARN_RECALLS`. */
        learnRecallCount: z.number().int().positive().optional(),
    }),
});
export type OpeningsState = z.infer<typeof openingsStateSchema>;

const endgamePositionSchema = z.object({
    id: z.string(),
    title: z.string(),
    fen: z.string(),
    objective: trainingObjectiveSchema,
    studentColor: endgameStudentColorSchema,
    objectiveSource: z.enum(["pending", "tablebase", "stockfish", "manual"]),
    category: z.string().optional(),
    /** A calculated objective that contradicts the one written in the PGN (kept until accepted). */
    computedObjective: trainingObjectiveSchema.optional(),
    computedSource: z.enum(["tablebase", "stockfish"]).optional(),
    theme: z.enum(["pawn", "rook", "minorPiece", "queen", "mixed", "other"]),
    sourcePgn: z.string().optional(),
    studySource: z
        .object({
            studyId: z.string(),
            chapterId: z.string(),
            path: z.array(z.number().int().nonnegative()),
        })
        .optional(),
    progress: z.object({
        attempts: z.number().int().nonnegative(),
        successes: z.number().int().nonnegative(),
        completed: z.boolean(),
        totalTimeMs: z.number().nonnegative(),
        lastOutcome: z.enum(["1-0", "0-1", "1/2-1/2", "*"]).nullable(),
        lastPlayedAt: z.string().nullable(),
        recognition: z.object({
            attempts: z.number().int().nonnegative(),
            successes: z.number().int().nonnegative(),
            failures: z.number().int().nonnegative(),
            totalTimeMs: z.number().nonnegative(),
            lastGuess: endgameOutcomeGuessSchema.nullable(),
            lastCorrect: z.boolean().nullable(),
            lastAnsweredAt: z.string().nullable(),
        }),
    }),
    createdAt: z.string(),
});
export type EndgamePosition = z.infer<typeof endgamePositionSchema>;
export type EndgameTheme = EndgamePosition["theme"];

const endgameSetSchema = z.object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    positionIds: z.array(z.string()),
    origin: z.enum(["bundled", "user"]),
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type EndgameSet = z.infer<typeof endgameSetSchema>;

export const basicMateIdSchema = z.enum(["kq", "kr", "kbb", "kbn"]);
export type BasicMateId = z.infer<typeof basicMateIdSchema>;

const basicMateRecordSchema = z.object({
    attempts: z.number().int().nonnegative(),
    successes: z.number().int().nonnegative(),
    bestTimeMs: z.number().nonnegative().nullable(),
    lastTimeMs: z.number().nonnegative().nullable(),
    lastPlayedAt: z.string().nullable(),
});
export type BasicMateRecord = z.infer<typeof basicMateRecordSchema>;

const endgamesStateSchema = z.object({
    sets: z.record(endgameSetSchema),
    positions: z.record(endgamePositionSchema),
    bundledContentVersion: z.number().int().nonnegative(),
    /** Timed basic mates (I-52); missing in data from before 8.9. */
    basicMates: z.record(basicMateRecordSchema).optional(),
});
export type EndgamesState = z.infer<typeof endgamesStateSchema>;

/** Material family of the included content, whose titles name their theme. */
export function inferEndgameTheme(title: string, fen: string): EndgameTheme {
    const normalized = title.toLowerCase();
    if (/queen|dama/.test(normalized)) return "queen";
    if (/rook|torre/.test(normalized)) return "rook";
    if (/knight|bishop|minor|caballo|alfil/.test(normalized)) return "minorPiece";
    if (/pawn|pe[oó]n/.test(normalized)) return "pawn";
    return endgameThemeFromFen(fen);
}

/**
 * Material family read from the position alone (I-08): imported books name their chapters in
 * their own way, so the title is not trusted.
 */
export function endgameThemeFromFen(fen: string): EndgameTheme {
    const board = fen.split(" ")[0]?.toLowerCase() ?? "";
    const groups = [
        board.includes("q"),
        board.includes("r"),
        board.includes("b") || board.includes("n"),
    ].filter(Boolean).length;
    if (groups > 1) return "mixed";
    if (board.includes("q")) return "queen";
    if (board.includes("r")) return "rook";
    if (board.includes("b") || board.includes("n")) return "minorPiece";
    if (board.includes("p")) return "pawn";
    return "other";
}

export const trainingAreasSchema = z.object({
    schemaVersion: z.literal(TRAINING_AREAS_SCHEMA_VERSION),
    tactics: tacticsStateSchema,
    openings: openingsStateSchema,
    endgames: endgamesStateSchema,
});
export type TrainingAreasState = z.infer<typeof trainingAreasSchema>;

export const persistedTrainingAreasSchema = z.preprocess((value) => {
    if (!value || typeof value !== "object") return value;
    let migrated = { ...(value as Record<string, unknown>) };

    if (migrated.schemaVersion === 1) {
        const tactics = migrated.tactics as Record<string, unknown> | undefined;
        const sets = (tactics?.sets as Record<string, Record<string, unknown>> | undefined) ?? {};
        const migratedSets = Object.fromEntries(
            Object.entries(sets).map(([id, set]) => {
                const config = (set.config as Record<string, unknown> | undefined) ?? {};
                return [
                    id,
                    {
                        ...set,
                        source: set.source ?? { kind: "embedded" },
                        config: {
                            ...config,
                            startingActor: config.startingActor ?? "student",
                            variationPolicy: config.variationPolicy ?? "mainline",
                            validationMode: config.validationMode ?? "auto",
                        },
                    },
                ];
            }),
        );
        migrated = { ...migrated, schemaVersion: 2, tactics: { ...tactics, sets: migratedSets } };
    }

    if (migrated.schemaVersion === 2) {
        const openings = migrated.openings as Record<string, unknown> | undefined;
        const repertoires =
            (openings?.repertoires as Record<string, Record<string, unknown>> | undefined) ?? {};
        const variants =
            (openings?.variants as Record<string, Record<string, unknown>> | undefined) ?? {};
        const lines =
            (openings?.lines as Record<string, Record<string, unknown>> | undefined) ?? {};
        const variantOrder = new Map<string, number>();
        Object.values(repertoires).forEach((repertoire) => {
            ((repertoire.variantIds as string[] | undefined) ?? []).forEach((id, index) =>
                variantOrder.set(id, index),
            );
        });

        migrated = {
            ...migrated,
            schemaVersion: 3,
            openings: {
                ...openings,
                repertoires: Object.fromEntries(
                    Object.entries(repertoires).map(([id, repertoire]) => [
                        id,
                        {
                            ...repertoire,
                            sourcePath: repertoire.sourcePath ?? repertoire.path ?? "",
                            recordCount:
                                repertoire.recordCount ??
                                (repertoire.variantIds as string[] | undefined)?.length ??
                                0,
                            subvariationPolicy: repertoire.subvariationPolicy ?? "mainline",
                        },
                    ]),
                ),
                variants: Object.fromEntries(
                    Object.entries(variants).map(([id, variant]) => {
                        const recordIndex = variantOrder.get(id) ?? 0;
                        return [
                            id,
                            {
                                ...variant,
                                sourceRecordIndex: variant.sourceRecordIndex ?? recordIndex,
                                trainingRecordIndex: variant.trainingRecordIndex ?? recordIndex,
                                contentType: variant.contentType ?? "theory",
                                commentCount: variant.commentCount ?? 0,
                                hasVariations: variant.hasVariations ?? false,
                            },
                        ];
                    }),
                ),
                lines: Object.fromEntries(
                    Object.entries(lines).map(([id, line]) => [
                        id,
                        {
                            ...line,
                            path: line.path ?? [],
                            plyCount:
                                line.plyCount ?? (line.moves as string[] | undefined)?.length ?? 0,
                            trainable: line.trainable ?? true,
                        },
                    ]),
                ),
            },
        };
    }

    if (migrated.schemaVersion === 3) {
        const endgames = migrated.endgames as Record<string, unknown> | undefined;
        migrated = {
            ...migrated,
            schemaVersion: 4,
            endgames: { ...endgames, bundledContentVersion: 0 },
        };
    }

    if (migrated.schemaVersion === 4) {
        const openings = migrated.openings as Record<string, unknown> | undefined;
        const variants =
            (openings?.variants as Record<string, Record<string, unknown>> | undefined) ?? {};
        const lines =
            (openings?.lines as Record<string, Record<string, unknown>> | undefined) ?? {};
        migrated = {
            ...migrated,
            schemaVersion: 5,
            openings: {
                ...openings,
                settings: { askLineDifficulty: true },
                lines: Object.fromEntries(
                    Object.entries(lines).map(([id, line]) => {
                        const variant = variants[line.variantId as string];
                        return [
                            id,
                            {
                                ...line,
                                sourceRecordIndex:
                                    line.sourceRecordIndex ?? variant?.sourceRecordIndex ?? null,
                                moveProgress: line.moveProgress ?? {},
                                session: line.session ?? {
                                    attempts: 0,
                                    completions: 0,
                                    flawless: 0,
                                    totalTimeMs: 0,
                                },
                            },
                        ];
                    }),
                ),
            },
        };
    }

    if (migrated.schemaVersion === 5) {
        const tactics = migrated.tactics as Record<string, unknown> | undefined;
        const sets = (tactics?.sets as Record<string, Record<string, unknown>> | undefined) ?? {};
        const attempts = (tactics?.attempts as Array<Record<string, unknown>> | undefined) ?? [];
        const migratedSets = Object.fromEntries(
            Object.entries(sets).map(([id, set]) => {
                const source = set.source as Record<string, unknown> | undefined;
                const exerciseIds = (set.exerciseIds as string[] | undefined) ?? [];
                const total =
                    source?.kind === "pgnFile"
                        ? Number(source.recordCount ?? 0)
                        : exerciseIds.length;
                const completedIds = new Set(
                    attempts
                        .filter((attempt) => attempt.setId === id && attempt.outcome === "correct")
                        .map((attempt) => String(attempt.exerciseId)),
                );
                let nextExerciseIndex = 0;
                while (nextExerciseIndex < total) {
                    const exerciseId =
                        source?.kind === "pgnFile"
                            ? `record-${nextExerciseIndex}`
                            : exerciseIds[nextExerciseIndex];
                    if (!exerciseId || !completedIds.has(exerciseId)) break;
                    nextExerciseIndex += 1;
                }
                if (nextExerciseIndex >= total) nextExerciseIndex = 0;
                return [
                    id,
                    {
                        ...set,
                        origin: set.origin ?? "user",
                        recommendedRating: set.recommendedRating ?? { min: null, max: null },
                        progress: set.progress ?? {
                            nextExerciseIndex,
                            autoAdvance: false,
                            activeCycle: null,
                            cycles: [],
                        },
                    },
                ];
            }),
        );
        migrated = {
            ...migrated,
            schemaVersion: 6,
            tactics: { ...tactics, sets: migratedSets },
        };
    }

    if (migrated.schemaVersion === 6) {
        const endgames = migrated.endgames as Record<string, unknown> | undefined;
        const sets = (endgames?.sets as Record<string, Record<string, unknown>> | undefined) ?? {};
        const positions =
            (endgames?.positions as Record<string, Record<string, unknown>> | undefined) ?? {};
        const bundledSetIds = new Set(
            Object.entries(sets)
                .filter(([, set]) =>
                    String(set.name ?? "")
                        .toLowerCase()
                        .startsWith("finales incluidos"),
                )
                .map(([id]) => id),
        );
        migrated = {
            ...migrated,
            schemaVersion: 7,
            endgames: {
                ...endgames,
                sets: Object.fromEntries(
                    Object.entries(sets).map(([id, set]) => [
                        id,
                        {
                            ...set,
                            origin: set.origin ?? (bundledSetIds.has(id) ? "bundled" : "user"),
                        },
                    ]),
                ),
                positions: Object.fromEntries(
                    Object.entries(positions).map(([id, position]) => [
                        id,
                        {
                            ...position,
                            theme:
                                position.theme ??
                                inferEndgameTheme(
                                    String(position.title ?? ""),
                                    String(position.fen ?? ""),
                                ),
                            progress: position.progress ?? {
                                attempts: 0,
                                successes: 0,
                                completed: false,
                                totalTimeMs: 0,
                                lastOutcome: null,
                                lastPlayedAt: null,
                            },
                        },
                    ]),
                ),
            },
        };
    }

    if (migrated.schemaVersion === 7) {
        const openings = migrated.openings as Record<string, unknown> | undefined;
        migrated = {
            ...migrated,
            schemaVersion: 8,
            openings: {
                ...openings,
                settings: {
                    askLineDifficulty: false,
                    evaluateOutsideRepertoire: false,
                },
            },
        };
    }

    if (migrated.schemaVersion === 8) {
        migrated = { ...migrated, schemaVersion: 9 };
    }

    if (migrated.schemaVersion === 9) {
        const endgames = migrated.endgames as Record<string, unknown> | undefined;
        const sets = (endgames?.sets as Record<string, Record<string, unknown>> | undefined) ?? {};
        const positions =
            (endgames?.positions as Record<string, Record<string, unknown>> | undefined) ?? {};
        const bundledPositionIds = new Set(
            Object.values(sets)
                .filter((set) => set.origin === "bundled")
                .flatMap((set) => (set.positionIds as string[] | undefined) ?? []),
        );
        migrated = {
            ...migrated,
            schemaVersion: 10,
            endgames: {
                ...endgames,
                positions: Object.fromEntries(
                    Object.entries(positions).map(([id, position]) => {
                        const sideToMove = inferEndgameStudentColor(String(position.fen ?? ""));
                        const bundledWinnerMovesSecond =
                            bundledPositionIds.has(id) && position.objective === "loss";
                        return [
                            id,
                            {
                                ...position,
                                objective: bundledWinnerMovesSecond ? "win" : position.objective,
                                studentColor:
                                    position.studentColor ??
                                    (bundledWinnerMovesSecond
                                        ? oppositeEndgameColor(sideToMove)
                                        : sideToMove),
                            },
                        ];
                    }),
                ),
            },
        };
    }

    if (migrated.schemaVersion === 10) {
        const endgames = migrated.endgames as Record<string, unknown> | undefined;
        const positions =
            (endgames?.positions as Record<string, Record<string, unknown>> | undefined) ?? {};
        migrated = {
            ...migrated,
            schemaVersion: 11,
            endgames: {
                ...endgames,
                positions: Object.fromEntries(
                    Object.entries(positions).map(([id, position]) => {
                        const progress =
                            (position.progress as Record<string, unknown> | undefined) ?? {};
                        return [
                            id,
                            {
                                ...position,
                                progress: {
                                    ...progress,
                                    recognition: progress.recognition ?? {
                                        attempts: 0,
                                        successes: 0,
                                        failures: 0,
                                        totalTimeMs: 0,
                                        lastGuess: null,
                                        lastCorrect: null,
                                        lastAnsweredAt: null,
                                    },
                                },
                            },
                        ];
                    }),
                ),
            },
        };
    }

    if (migrated.schemaVersion === 11) {
        const tactics = migrated.tactics as Record<string, unknown> | undefined;
        const exercises =
            (tactics?.exercises as Record<string, Record<string, unknown>> | undefined) ?? {};
        migrated = {
            ...migrated,
            schemaVersion: TRAINING_AREAS_SCHEMA_VERSION,
            tactics: {
                ...tactics,
                exercises: Object.fromEntries(
                    Object.entries(exercises).map(([id, exercise]) => {
                        const source =
                            (exercise.source as Record<string, unknown> | undefined) ?? {};
                        const playerAnalysis = source.playerAnalysis as
                            | Record<string, unknown>
                            | undefined;
                        if (!playerAnalysis) return [id, exercise];
                        const fen = String(exercise.fen ?? "");
                        const solution = (exercise.solutionMoves as string[] | undefined) ?? [];
                        return [
                            id,
                            {
                                ...exercise,
                                source: {
                                    ...source,
                                    playerAnalysis: {
                                        ...playerAnalysis,
                                        mode: playerAnalysis.mode ?? "improveDecision",
                                        fen: playerAnalysis.fen ?? fen,
                                        sideToMove:
                                            playerAnalysis.sideToMove ??
                                            inferEndgameStudentColor(fen),
                                        solution: playerAnalysis.solution ?? solution,
                                    },
                                },
                            },
                        ];
                    }),
                ),
            },
        };
    }

    return migrated;
}, trainingAreasSchema);

export type ParsedTrainingRecord = {
    fen: string;
    moves: string[];
    title: string;
    sourcePgn?: string;
    playerAnalysis?: TacticsExercise["source"]["playerAnalysis"];
    studySource?: NonNullable<TacticsExercise["source"]["study"]>;
    endgameObjective?: TrainingObjective;
    endgameStudentColor?: EndgameStudentColor;
    hasExplicitFen: boolean;
};

export type ParseTrainingRecordsOptions = {
    requireExplicitFen?: boolean;
    skipInvalid?: boolean;
};

export function areaId(prefix: string): string {
    if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
        return `${prefix}-${crypto.randomUUID()}`;
    }
    return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

export function createEmptyTrainingAreas(): TrainingAreasState {
    return {
        schemaVersion: TRAINING_AREAS_SCHEMA_VERSION,
        tactics: { sets: {}, exercises: {}, attempts: [] },
        openings: {
            repertoires: {},
            variants: {},
            lines: {},
            settings: {
                askLineDifficulty: false,
                evaluateOutsideRepertoire: false,
            },
        },
        endgames: { sets: {}, positions: {}, bundledContentVersion: 0 },
    };
}

export function inferEndgameStudentColor(fen: string): EndgameStudentColor {
    return fen.trim().split(/\s+/)[1] === "b" ? "black" : "white";
}

export function oppositeEndgameColor(color: EndgameStudentColor): EndgameStudentColor {
    return color === "white" ? "black" : "white";
}

export function parseEndgameRecordMetadata(pgn: string): {
    objective?: TrainingObjective;
    studentColor?: EndgameStudentColor;
} {
    const objectiveValue = /^\[ChessLabEndgameObjective\s+"([^"]+)"\]$/im
        .exec(pgn)?.[1]
        ?.trim()
        .toLowerCase();
    const studentColorValue = /^\[ChessLabEndgameStudentColor\s+"([^"]+)"\]$/im
        .exec(pgn)?.[1]
        ?.trim()
        .toLowerCase();
    const objective = trainingObjectiveSchema.safeParse(objectiveValue);
    const studentColor = endgameStudentColorSchema.safeParse(studentColorValue);
    return {
        objective: objective.success ? objective.data : undefined,
        studentColor: studentColor.success ? studentColor.data : undefined,
    };
}

export function endgameObjectiveFromTablebase(
    category: string,
    sideToMove: EndgameStudentColor,
    studentColor: EndgameStudentColor,
): TrainingObjective {
    if (category === "win") return sideToMove === studentColor ? "win" : "loss";
    if (category === "loss") return sideToMove === studentColor ? "loss" : "win";
    if (["draw", "blessed-loss", "cursed-win"].includes(category)) return "draw";
    return "unknown";
}

function isFenLine(value: string): boolean {
    return positionFromFen(value.trim())[0] !== null;
}

function splitPgnRecords(raw: string): string[] {
    const lines = normalizePgnLineEndings(raw).split("\n");
    const blocks: string[] = [];
    let current: string[] = [];

    for (const line of lines) {
        const isHeaderStart = /^\s*\[Event\s+"/i.test(line);
        if (isHeaderStart && current.some((entry) => entry.trim())) {
            blocks.push(current.join("\n").trim());
            current = [];
        }
        current.push(line);
    }

    if (current.some((entry) => entry.trim())) {
        blocks.push(current.join("\n").trim());
    }

    return blocks.filter(Boolean);
}

export async function parseTrainingRecords(
    raw: string,
    options: ParseTrainingRecordsOptions = {},
): Promise<ParsedTrainingRecord[]> {
    const trimmed = raw.trim();
    if (!trimmed) throw new Error(i18n.t("Errors.FileEmpty", "The file is empty."));

    const nonEmptyLines = trimmed
        .split(/\r\n?|\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    if (nonEmptyLines.length > 0 && nonEmptyLines.every(isFenLine)) {
        return nonEmptyLines.map((fen, index) => ({
            fen,
            moves: [],
            title: i18n.t("Training.PositionFallbackName", "Position {{number}}", {
                number: index + 1,
            }),
            hasExplicitFen: true,
        }));
    }

    const records: ParsedTrainingRecord[] = [];
    for (const [index, block] of splitPgnRecords(trimmed).entries()) {
        const explicitFen = /^\s*\[FEN\s+"([^"]*)"\s*\]/im.exec(block)?.[1]?.trim();
        if (options.requireExplicitFen && (!explicitFen || !positionFromFen(explicitFen)[0])) {
            if (options.skipInvalid) continue;
            throw new Error(
                i18n.t(
                    "Errors.RecordNoValidFen",
                    "Record {{number}} does not contain a valid FEN position.",
                    { number: index + 1 },
                ),
            );
        }

        try {
            const tree = await parsePGN(block);
            const fen = tree.headers.fen.trim();
            if (!positionFromFen(fen)[0]) {
                throw new Error(
                    i18n.t(
                        "Errors.RecordNoValidFen",
                        "Record {{number}} does not contain a valid FEN position.",
                        { number: index + 1 },
                    ),
                );
            }
            const endgameMetadata = parseEndgameRecordMetadata(block);

            records.push({
                fen,
                moves: getMainLine(tree.root),
                title:
                    tree.headers.other?.ChapterName?.trim() ||
                    getGameName(tree.headers) ||
                    i18n.t("Training.PositionFallbackName", "Position {{number}}", {
                        number: index + 1,
                    }),
                sourcePgn: block,
                endgameObjective: endgameMetadata.objective,
                endgameStudentColor: endgameMetadata.studentColor,
                hasExplicitFen: explicitFen !== undefined,
            });
        } catch (error) {
            if (!options.skipInvalid) throw error;
        }
    }

    return records;
}

export function addTacticsSet(
    state: TacticsState,
    name: string,
    description: string,
    records: ParsedTrainingRecord[],
    options: { config?: Partial<TacticsSet["config"]> } = {},
): TacticsState {
    const setId = areaId("tactics-set");
    const createdAt = timestamp();
    const exercises = { ...state.exercises };
    const exerciseIds = records.map((record) => {
        const id = areaId("tactic");
        exercises[id] = {
            id,
            title: record.title,
            fen: record.fen,
            solutionMoves: record.moves,
            tags: [],
            source: {
                label: record.title,
                pgn: record.sourcePgn,
                playerAnalysis: record.playerAnalysis,
                study: record.studySource,
            },
            createdAt,
        };
        return id;
    });

    return {
        ...state,
        exercises,
        sets: {
            ...state.sets,
            [setId]: {
                id: setId,
                name,
                description,
                exerciseIds,
                source: { kind: "embedded" },
                origin: "user",
                recommendedRating: { min: null, max: null },
                progress: {
                    nextExerciseIndex: 0,
                    autoAdvance: false,
                    activeCycle: null,
                    cycles: [],
                },
                config: {
                    acceptanceThresholdCp: TACTICS_ACCEPTANCE_THRESHOLD_CP,
                    mode: "guided",
                    startingActor: "student",
                    variationPolicy: "mainline",
                    validationMode: "auto",
                    ...options.config,
                },
                createdAt,
                updatedAt: createdAt,
            },
        },
    };
}

export function addTacticsExerciseToSet(
    state: TacticsState,
    setId: string,
    record: ParsedTrainingRecord,
    tags: string[] = [],
): TacticsState {
    const set = state.sets[setId];
    if (!set || set.origin !== "user" || set.source?.kind === "pgnFile") return state;
    const duplicate = set.exerciseIds.some((exerciseId) => {
        const exercise = state.exercises[exerciseId];
        const existing = exercise?.source.playerAnalysis;
        const incoming = record.playerAnalysis;
        const existingStudy = exercise?.source.study;
        const incomingStudy = record.studySource;
        return (
            Boolean(
                existing &&
                incoming &&
                existing.databasePath === incoming.databasePath &&
                existing.gameId === incoming.gameId &&
                existing.ply === incoming.ply &&
                existing.mode === incoming.mode,
            ) ||
            Boolean(
                existingStudy &&
                incomingStudy &&
                existingStudy.studyId === incomingStudy.studyId &&
                existingStudy.chapterId === incomingStudy.chapterId &&
                existingStudy.path.join(",") === incomingStudy.path.join(","),
            )
        );
    });
    if (duplicate) return state;

    const id = areaId("tactic");
    const createdAt = timestamp();
    return {
        ...state,
        exercises: {
            ...state.exercises,
            [id]: {
                id,
                title: record.title,
                fen: record.fen,
                solutionMoves: record.moves,
                tags,
                source: {
                    label: record.title,
                    pgn: record.sourcePgn,
                    playerAnalysis: record.playerAnalysis,
                    study: record.studySource,
                },
                createdAt,
            },
        },
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                exerciseIds: [...set.exerciseIds, id],
                updatedAt: createdAt,
            },
        },
    };
}

export function addTacticsFileSet(
    state: TacticsState,
    input: {
        name: string;
        description: string;
        path: string;
        filename: string;
        recordCount: number;
        skippedRecords?: number[];
        config: TacticsSet["config"];
        recommendedRating?: TacticsSet["recommendedRating"];
        course?: TacticsSet["course"];
    },
): TacticsState {
    const setId = areaId("tactics-set");
    const createdAt = timestamp();
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                id: setId,
                name: input.name,
                description: input.description,
                exerciseIds: [],
                source: {
                    kind: "pgnFile",
                    path: input.path,
                    filename: input.filename,
                    recordCount: input.recordCount,
                    ...(input.skippedRecords?.length
                        ? { skippedRecords: [...input.skippedRecords].sort((a, b) => a - b) }
                        : {}),
                },
                origin: "user",
                recommendedRating: input.recommendedRating ?? { min: null, max: null },
                progress: {
                    nextExerciseIndex: 0,
                    autoAdvance: false,
                    activeCycle: null,
                    cycles: [],
                },
                ...(input.course ? { course: input.course } : {}),
                config: input.config,
                createdAt,
                updatedAt: createdAt,
            },
        },
    };
}

export type TacticsCourse = {
    name: string;
    /** Its sets (themes), in course order. */
    sets: TacticsSet[];
};

/** Courses by name (sets in theme order) and the sets that belong to none, as given. */
export function groupTacticsSetsByCourse(sets: TacticsSet[]): {
    courses: TacticsCourse[];
    loose: TacticsSet[];
} {
    const byName = new Map<string, TacticsSet[]>();
    const loose: TacticsSet[] = [];
    for (const set of sets) {
        const name = set.course?.name.trim();
        if (!name) {
            loose.push(set);
            continue;
        }
        byName.set(name, [...(byName.get(name) ?? []), set]);
    }
    const courses = [...byName.entries()]
        .map(([name, courseSets]) => ({
            name,
            sets: [...courseSets].sort(
                (a, b) =>
                    (a.course?.order ?? 0) - (b.course?.order ?? 0) ||
                    a.name.localeCompare(b.name, undefined, { numeric: true }),
            ),
        }))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    return { courses, loose };
}

/**
 * Moves a set into a course (at its end) or, with an empty name, out of any course. Staying in
 * the same course keeps its place.
 */
export function setTacticsSetCourse(
    state: TacticsState,
    setId: string,
    courseName: string,
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    const name = courseName.trim();
    if ((set.course?.name ?? "") === name) return state;
    const { course: _previous, ...rest } = set;
    if (!name) {
        return {
            ...state,
            sets: { ...state.sets, [setId]: { ...rest, updatedAt: timestamp() } },
        };
    }
    const orders = Object.values(state.sets)
        .filter((other) => other.course?.name === name)
        .map((other) => other.course?.order ?? 0);
    const order = orders.length > 0 ? Math.max(...orders) + 1 : 0;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: { ...rest, course: { name, order }, updatedAt: timestamp() },
        },
    };
}

/** Adds sets to a course, at its end and in the order given; sets already in it keep their place. */
export function addSetsToTacticsCourse(
    state: TacticsState,
    setIds: string[],
    courseName: string,
): TacticsState {
    return setIds.reduce((next, setId) => setTacticsSetCourse(next, setId, courseName), state);
}

/** Moves a set one place up (-1) or down (1) inside its course. */
export function moveTacticsSetInCourse(
    state: TacticsState,
    setId: string,
    direction: -1 | 1,
): TacticsState {
    const name = state.sets[setId]?.course?.name;
    if (!name) return state;
    const course = groupTacticsSetsByCourse(Object.values(state.sets)).courses.find(
        (group) => group.name === name,
    );
    if (!course) return state;
    const ids = course.sets.map((set) => set.id);
    const from = ids.indexOf(setId);
    const to = from + direction;
    if (from < 0 || to < 0 || to >= ids.length) return state;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    const updatedAt = timestamp();
    const sets = { ...state.sets };
    ids.forEach((id, order) => {
        const set = sets[id];
        if (set.course?.order !== order) sets[id] = { ...set, course: { name, order }, updatedAt };
    });
    return { ...state, sets };
}

/** The first theme of a course with exercises still to solve, or null when all are done. */
export function nextTacticsCourseSet(state: TacticsState, course: TacticsCourse) {
    return (
        course.sets.find((set) => {
            const progress = getTacticsSetProgress(state, set.id);
            return progress.completed < progress.total;
        }) ?? null
    );
}

export type TacticsCourseQueueItem = { setId: string; index: number };

/**
 * Exercises for a session over a whole course. `pending` leaves out the ones already solved,
 * `mistakes` keeps those ever failed and `stillFailed` those whose last attempt failed (solving
 * one takes it out); `size` 0 means all. Sets checked only by the engine are
 * left out (`skippedSetIds`): a mixed session needs prepared solutions.
 */
export function buildTacticsCourseQueue(
    state: TacticsState,
    course: TacticsCourse,
    options: {
        source: "all" | "pending" | "mistakes" | "stillFailed";
        order: "shuffle" | "course";
        size: number;
    },
    random: () => number = Math.random,
): { queue: TacticsCourseQueueItem[]; skippedSetIds: string[] } {
    const queue: TacticsCourseQueueItem[] = [];
    const skippedSetIds: string[] = [];
    for (const set of course.sets) {
        if (set.config.validationMode === "engine") {
            skippedSetIds.push(set.id);
            continue;
        }
        const total = getTacticsSetSize(set);
        const completed = new Set(getTacticsCompletedIndexes(state, set.id));
        const failed = new Set<number>();
        // Attempts are stored in the order they were made, so the last one per exercise wins.
        const lastOutcome = new Map<number, TacticsAttempt["outcome"]>();
        for (const attempt of state.attempts) {
            if (attempt.setId !== set.id) continue;
            const index = getTacticsExerciseIndex(set, attempt.exerciseId);
            if (attempt.outcome === "incorrect") failed.add(index);
            if (attempt.outcome !== "unsupported") lastOutcome.set(index, attempt.outcome);
        }
        for (let index = 0; index < total; index++) {
            if (options.source === "pending" && completed.has(index)) continue;
            if (options.source === "mistakes" && !failed.has(index)) continue;
            if (options.source === "stillFailed" && lastOutcome.get(index) !== "incorrect")
                continue;
            queue.push({ setId: set.id, index });
        }
    }
    if (options.order === "shuffle") {
        for (let i = queue.length - 1; i > 0; i--) {
            const j = Math.floor(random() * (i + 1));
            [queue[i], queue[j]] = [queue[j], queue[i]];
        }
    }
    return {
        queue: options.size > 0 ? queue.slice(0, options.size) : queue,
        skippedSetIds,
    };
}

/** Renames a course; merging into an existing course keeps both groups' order, the old after. */
export function renameTacticsCourse(state: TacticsState, from: string, to: string): TacticsState {
    const name = to.trim();
    if (!name || name === from) return state;
    const existing = Object.values(state.sets)
        .filter((set) => set.course?.name === name)
        .map((set) => set.course?.order ?? 0);
    const offset = existing.length > 0 ? Math.max(...existing) + 1 : 0;
    const updatedAt = timestamp();
    const sets = { ...state.sets };
    for (const set of Object.values(state.sets)) {
        if (set.course?.name !== from) continue;
        sets[set.id] = {
            ...set,
            course: { name, order: set.course.order + offset },
            updatedAt,
        };
    }
    return { ...state, sets };
}

/** Ungroups a course: its sets stay, with their progress, as loose sets. */
export function ungroupTacticsCourse(state: TacticsState, name: string): TacticsState {
    const updatedAt = timestamp();
    const sets = { ...state.sets };
    for (const set of Object.values(state.sets)) {
        if (set.course?.name !== name) continue;
        const { course: _course, ...rest } = set;
        sets[set.id] = { ...rest, updatedAt };
    }
    return { ...state, sets };
}

/** Deletes a course and its user sets (their PGN files stay on disk). */
export function deleteTacticsCourse(state: TacticsState, name: string): TacticsState {
    return Object.values(state.sets)
        .filter((set) => set.course?.name === name && set.origin === "user")
        .reduce((next, set) => deleteTacticsSet(next, set.id), state);
}

/** Progress of a whole course: puzzles completed over all its sets. */
export function getTacticsCourseProgress(state: TacticsState, course: TacticsCourse) {
    let total = 0;
    let completed = 0;
    let attempted = 0;
    for (const set of course.sets) {
        const progress = getTacticsSetProgress(state, set.id);
        total += progress.total;
        completed += progress.completed;
        attempted += progress.attempted;
    }
    return {
        total,
        completed,
        attempted,
        percent: total > 0 ? Math.round((completed / total) * 100) : 0,
    };
}

export function updateTacticsSetConfig(
    state: TacticsState,
    setId: string,
    config: TacticsSet["config"],
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: { ...set, config, updatedAt: timestamp() },
        },
    };
}

export function updateTacticsSetMetadata(
    state: TacticsState,
    setId: string,
    input: Pick<TacticsSet, "name" | "description" | "recommendedRating">,
): TacticsState {
    const set = state.sets[setId];
    if (!set || !input.name.trim()) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                name: input.name.trim(),
                description: input.description.trim(),
                recommendedRating: input.recommendedRating,
                updatedAt: timestamp(),
            },
        },
    };
}

export function setTacticsResumeIndex(
    state: TacticsState,
    setId: string,
    nextExerciseIndex: number,
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                progress: {
                    ...set.progress,
                    nextExerciseIndex: Math.max(0, Math.floor(nextExerciseIndex)),
                },
                updatedAt: timestamp(),
            },
        },
    };
}

export function getTacticsExerciseIndex(set: TacticsSet, exerciseId: string): number {
    if (set.source?.kind === "pgnFile") {
        const match = /^record-(\d+)$/.exec(exerciseId);
        return match ? Number(match[1]) : -1;
    }
    return set.exerciseIds.indexOf(exerciseId);
}

export function getTacticsCompletedIndexes(
    state: TacticsState,
    setId: string,
    cycleNumber?: number | null,
): number[] {
    const set = state.sets[setId];
    if (!set) return [];
    const total = getTacticsSetSize(set);
    return Array.from(
        new Set(
            state.attempts
                .filter(
                    (attempt) =>
                        attempt.setId === setId &&
                        attempt.outcome === "correct" &&
                        (cycleNumber == null || attempt.cycleNumber === cycleNumber),
                )
                .map((attempt) => getTacticsExerciseIndex(set, attempt.exerciseId))
                .filter((index) => index >= 0 && index < total),
        ),
    ).sort((left, right) => left - right);
}

export function getTacticsFirstIncompleteIndex(
    state: TacticsState,
    setId: string,
    cycleNumber?: number | null,
): number {
    const set = state.sets[setId];
    if (!set) return 0;
    const completed = new Set(getTacticsCompletedIndexes(state, setId, cycleNumber));
    const total = getTacticsSetSize(set);
    for (let index = 0; index < total; index += 1) {
        if (!completed.has(index)) return index;
    }
    return 0;
}

export function updateTacticsAutoAdvance(
    state: TacticsState,
    setId: string,
    autoAdvance: boolean,
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                progress: { ...set.progress, autoAdvance },
                updatedAt: timestamp(),
            },
        },
    };
}

export function saveTacticsActiveCycle(
    state: TacticsState,
    setId: string,
    activeCycle: TacticsActiveCycle | null,
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                progress: { ...set.progress, activeCycle },
                updatedAt: timestamp(),
            },
        },
    };
}

export function completeTacticsCycle(
    state: TacticsState,
    setId: string,
    summary: Omit<TacticsCycleSummary, "id" | "completedAt">,
): TacticsState {
    const set = state.sets[setId];
    if (!set) return state;
    return {
        ...state,
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                progress: {
                    ...set.progress,
                    activeCycle: null,
                    cycles: [
                        ...set.progress.cycles,
                        {
                            ...summary,
                            id: areaId("tactics-cycle"),
                            completedAt: timestamp(),
                        },
                    ],
                },
                updatedAt: timestamp(),
            },
        },
    };
}

export function deleteTacticsSet(state: TacticsState, setId: string): TacticsState {
    const set = state.sets[setId];
    if (!set || set.origin === "bundled") return state;
    const sets = { ...state.sets };
    const exercises = { ...state.exercises };
    delete sets[setId];
    for (const exerciseId of set.exerciseIds) delete exercises[exerciseId];
    return {
        sets,
        exercises,
        attempts: state.attempts.filter((attempt) => attempt.setId !== setId),
    };
}

export function getTacticsSetSize(set: TacticsSet): number {
    return set.source?.kind === "pgnFile" ? set.source.recordCount : set.exerciseIds.length;
}

export function recordTacticsAttempt(
    state: TacticsState,
    attempt: Omit<TacticsAttempt, "id" | "createdAt">,
): TacticsState {
    return {
        ...state,
        attempts: [
            ...state.attempts,
            { ...attempt, id: areaId("tactic-attempt"), createdAt: timestamp() },
        ],
    };
}

export function addOpeningRepertoire(
    state: OpeningsState,
    input: {
        name: string;
        color: OpeningRepertoire["color"];
        description: string;
        path: string;
        sourcePath: string;
        recordCount: number;
        subvariationPolicy: OpeningRepertoire["subvariationPolicy"];
        variants: Array<{
            name: string;
            sourceRecordIndex: number;
            trainingRecordIndex: number;
            contentType: OpeningVariant["contentType"];
            group?: string;
            commentCount: number;
            hasVariations: boolean;
            lines: Array<{
                name: string;
                fen: string;
                moves: string[];
                path: number[];
                plyCount: number;
                trainable: boolean;
            }>;
        }>;
    },
): OpeningsState {
    const repertoireId = areaId("repertoire");
    const createdAt = timestamp();
    const variants = { ...state.variants };
    const lines = { ...state.lines };
    const variantIds: string[] = [];

    for (const importedVariant of input.variants) {
        const variantId = areaId("variant");
        const lineIds = importedVariant.lines.map((importedLine) => {
            const lineId = areaId("line");
            lines[lineId] = {
                id: lineId,
                variantId,
                name: importedLine.name,
                fen: importedLine.fen,
                moves: importedLine.moves,
                path: importedLine.path,
                plyCount: importedLine.plyCount,
                trainable: importedLine.trainable,
                sourceRecordIndex: importedVariant.sourceRecordIndex,
                moveProgress: {},
                session: {
                    attempts: 0,
                    completions: 0,
                    flawless: 0,
                    totalTimeMs: 0,
                },
            };
            return lineId;
        });
        variants[variantId] = {
            id: variantId,
            repertoireId,
            name: importedVariant.name,
            lineIds,
            sourceRecordIndex: importedVariant.sourceRecordIndex,
            trainingRecordIndex: importedVariant.trainingRecordIndex,
            contentType: importedVariant.contentType,
            ...(importedVariant.group ? { group: importedVariant.group } : {}),
            commentCount: importedVariant.commentCount,
            hasVariations: importedVariant.hasVariations,
        };
        variantIds.push(variantId);
    }

    return {
        ...state,
        variants,
        lines,
        repertoires: {
            ...state.repertoires,
            [repertoireId]: {
                id: repertoireId,
                name: input.name,
                color: input.color,
                description: input.description,
                path: input.path,
                sourcePath: input.sourcePath,
                recordCount: input.recordCount,
                variantIds,
                acceptanceThresholdCp: TACTICS_ACCEPTANCE_THRESHOLD_CP,
                subvariationPolicy: input.subvariationPolicy,
                createdAt,
                updatedAt: createdAt,
            },
        },
    };
}

export function addBlankOpeningVariant(
    state: OpeningsState,
    repertoireId: string,
    name: string,
): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire) return state;
    const variantId = areaId("variant");
    const recordIndex = repertoire.variantIds.length;
    return {
        ...state,
        repertoires: {
            ...state.repertoires,
            [repertoireId]: {
                ...repertoire,
                recordCount: repertoire.recordCount + 1,
                variantIds: [...repertoire.variantIds, variantId],
                updatedAt: timestamp(),
            },
        },
        variants: {
            ...state.variants,
            [variantId]: {
                id: variantId,
                repertoireId,
                name,
                lineIds: [],
                sourceRecordIndex: recordIndex,
                trainingRecordIndex: recordIndex,
                contentType: "theory",
                commentCount: 0,
                hasVariations: false,
            },
        },
    };
}

export function addOpeningVariantFolder(
    state: OpeningsState,
    repertoireId: string,
    name: string,
): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire || !name.trim()) return state;
    const variantId = areaId("variant");
    const fallbackSourceRecordIndex =
        repertoire.variantIds.map((id) => state.variants[id]).find(Boolean)?.sourceRecordIndex ?? 0;
    return touchOpeningRepertoire(
        {
            ...state,
            repertoires: {
                ...state.repertoires,
                [repertoireId]: {
                    ...repertoire,
                    variantIds: [...repertoire.variantIds, variantId],
                },
            },
            variants: {
                ...state.variants,
                [variantId]: {
                    id: variantId,
                    repertoireId,
                    name: name.trim(),
                    lineIds: [],
                    sourceRecordIndex: fallbackSourceRecordIndex,
                    trainingRecordIndex: repertoire.variantIds.length,
                    contentType: "theory",
                    commentCount: 0,
                    hasVariations: false,
                },
            },
        },
        repertoireId,
    );
}

export function updateOpeningRepertoire(
    state: OpeningsState,
    repertoireId: string,
    input: Pick<OpeningRepertoire, "name" | "description">,
): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire) return state;
    return {
        ...state,
        repertoires: {
            ...state.repertoires,
            [repertoireId]: {
                ...repertoire,
                name: input.name,
                description: input.description,
                updatedAt: timestamp(),
            },
        },
    };
}

export function updateOpeningVariant(
    state: OpeningsState,
    variantId: string,
    input: Pick<OpeningVariant, "name" | "contentType">,
): OpeningsState {
    const variant = state.variants[variantId];
    if (!variant) return state;
    const lines = { ...state.lines };
    if (input.contentType !== "theory") {
        for (const lineId of variant.lineIds) {
            const line = lines[lineId];
            if (line) lines[lineId] = { ...line, trainable: false };
        }
    }
    return {
        ...state,
        lines,
        variants: {
            ...state.variants,
            [variantId]: { ...variant, ...input },
        },
        repertoires: {
            ...state.repertoires,
            [variant.repertoireId]: {
                ...state.repertoires[variant.repertoireId],
                updatedAt: timestamp(),
            },
        },
    };
}

export function updateOpeningLineTrainable(
    state: OpeningsState,
    lineId: string,
    trainable: boolean,
): OpeningsState {
    const line = state.lines[lineId];
    if (!line) return state;
    const variant = state.variants[line.variantId];
    if (!variant || variant.contentType !== "theory") return state;
    return {
        ...state,
        lines: { ...state.lines, [lineId]: { ...line, trainable } },
        repertoires: {
            ...state.repertoires,
            [variant.repertoireId]: {
                ...state.repertoires[variant.repertoireId],
                updatedAt: timestamp(),
            },
        },
    };
}

export function moveOpeningVariant(
    state: OpeningsState,
    repertoireId: string,
    variantId: string,
    direction: "up" | "down",
): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire) return state;
    const index = repertoire.variantIds.indexOf(variantId);
    const target = direction === "up" ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= repertoire.variantIds.length) return state;
    const variantIds = [...repertoire.variantIds];
    [variantIds[index], variantIds[target]] = [variantIds[target], variantIds[index]];
    return {
        ...state,
        repertoires: {
            ...state.repertoires,
            [repertoireId]: { ...repertoire, variantIds, updatedAt: timestamp() },
        },
    };
}

function touchOpeningRepertoire(state: OpeningsState, repertoireId: string): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire) return state;
    return {
        ...state,
        repertoires: {
            ...state.repertoires,
            [repertoireId]: { ...repertoire, updatedAt: timestamp() },
        },
    };
}

function normalizeOpeningVariantOrder(state: OpeningsState, repertoireId: string): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (!repertoire) return state;
    const variants = { ...state.variants };
    repertoire.variantIds.forEach((variantId, trainingRecordIndex) => {
        const variant = variants[variantId];
        if (variant) variants[variantId] = { ...variant, trainingRecordIndex };
    });
    return { ...state, variants };
}

export function reorderOpeningVariant(
    state: OpeningsState,
    repertoireId: string,
    sourceIndex: number,
    destinationIndex: number,
): OpeningsState {
    const repertoire = state.repertoires[repertoireId];
    if (
        !repertoire ||
        sourceIndex === destinationIndex ||
        sourceIndex < 0 ||
        destinationIndex < 0 ||
        sourceIndex >= repertoire.variantIds.length ||
        destinationIndex >= repertoire.variantIds.length
    ) {
        return state;
    }
    const variantIds = [...repertoire.variantIds];
    const [variantId] = variantIds.splice(sourceIndex, 1);
    variantIds.splice(destinationIndex, 0, variantId);
    const reordered = touchOpeningRepertoire(
        {
            ...state,
            repertoires: {
                ...state.repertoires,
                [repertoireId]: { ...repertoire, variantIds },
            },
        },
        repertoireId,
    );
    return normalizeOpeningVariantOrder(reordered, repertoireId);
}

export function addOpeningLine(
    state: OpeningsState,
    variantId: string,
    input: Pick<OpeningLine, "name" | "fen" | "moves">,
): OpeningsState {
    const variant = state.variants[variantId];
    if (!variant) return state;
    const lineId = areaId("line");
    return touchOpeningRepertoire(
        {
            ...state,
            variants: {
                ...state.variants,
                [variantId]: { ...variant, lineIds: [...variant.lineIds, lineId] },
            },
            lines: {
                ...state.lines,
                [lineId]: {
                    id: lineId,
                    variantId,
                    name: input.name,
                    fen: input.fen,
                    moves: input.moves,
                    path: [],
                    plyCount: input.moves.length,
                    trainable: variant.contentType === "theory",
                    sourceRecordIndex: null,
                    moveProgress: {},
                    session: {
                        attempts: 0,
                        completions: 0,
                        flawless: 0,
                        totalTimeMs: 0,
                    },
                },
            },
        },
        variant.repertoireId,
    );
}

export function renameOpeningLine(
    state: OpeningsState,
    lineId: string,
    name: string,
): OpeningsState {
    const line = state.lines[lineId];
    const variant = line ? state.variants[line.variantId] : undefined;
    if (!line || !variant || !name.trim()) return state;
    return touchOpeningRepertoire(
        { ...state, lines: { ...state.lines, [lineId]: { ...line, name: name.trim() } } },
        variant.repertoireId,
    );
}

export function moveOpeningLine(
    state: OpeningsState,
    lineId: string,
    targetVariantId: string,
    destinationIndex: number,
): OpeningsState {
    const line = state.lines[lineId];
    const sourceVariant = line ? state.variants[line.variantId] : undefined;
    const targetVariant = state.variants[targetVariantId];
    if (
        !line ||
        !sourceVariant ||
        !targetVariant ||
        sourceVariant.repertoireId !== targetVariant.repertoireId
    ) {
        return state;
    }
    const variants = { ...state.variants };
    const sourceLineIds = sourceVariant.lineIds.filter((id) => id !== lineId);
    const targetLineIds =
        sourceVariant.id === targetVariant.id ? sourceLineIds : [...targetVariant.lineIds];
    targetLineIds.splice(Math.min(Math.max(destinationIndex, 0), targetLineIds.length), 0, lineId);
    variants[sourceVariant.id] = { ...sourceVariant, lineIds: sourceLineIds };
    variants[targetVariant.id] = { ...targetVariant, lineIds: targetLineIds };
    return touchOpeningRepertoire(
        {
            ...state,
            variants,
            lines: { ...state.lines, [lineId]: { ...line, variantId: targetVariantId } },
        },
        targetVariant.repertoireId,
    );
}

export function deleteOpeningLine(state: OpeningsState, lineId: string): OpeningsState {
    const line = state.lines[lineId];
    const variant = line ? state.variants[line.variantId] : undefined;
    if (!line || !variant) return state;
    const lines = { ...state.lines };
    delete lines[lineId];
    return touchOpeningRepertoire(
        {
            ...state,
            lines,
            variants: {
                ...state.variants,
                [variant.id]: {
                    ...variant,
                    lineIds: variant.lineIds.filter((id) => id !== lineId),
                },
            },
        },
        variant.repertoireId,
    );
}

export function deleteOpeningVariant(state: OpeningsState, variantId: string): OpeningsState {
    const variant = state.variants[variantId];
    if (!variant) return state;
    const repertoire = state.repertoires[variant.repertoireId];
    if (!repertoire) return state;
    const variants = { ...state.variants };
    const lines = { ...state.lines };
    delete variants[variantId];
    variant.lineIds.forEach((lineId) => delete lines[lineId]);
    const next = touchOpeningRepertoire(
        {
            ...state,
            variants,
            lines,
            repertoires: {
                ...state.repertoires,
                [repertoire.id]: {
                    ...repertoire,
                    variantIds: repertoire.variantIds.filter((id) => id !== variantId),
                },
            },
        },
        repertoire.id,
    );
    return normalizeOpeningVariantOrder(next, repertoire.id);
}

/**
 * Removes a section. Its lines are deleted with it, or first moved to the end of another section
 * of the same repertoire, keeping their training progress.
 */
export function removeOpeningSection(
    state: OpeningsState,
    variantId: string,
    moveLinesTo: string | null,
): OpeningsState {
    const variant = state.variants[variantId];
    if (!variant) return state;
    let next = state;
    const target = moveLinesTo ? state.variants[moveLinesTo] : undefined;
    if (target && target.id !== variantId && target.repertoireId === variant.repertoireId) {
        for (const lineId of variant.lineIds) {
            next = moveOpeningLine(next, lineId, target.id, Number.MAX_SAFE_INTEGER);
        }
    }
    return deleteOpeningVariant(next, variantId);
}

export function deleteOpeningRepertoire(state: OpeningsState, repertoireId: string): OpeningsState {
    if (!state.repertoires[repertoireId]) return state;
    const repertoires = { ...state.repertoires };
    const variants = { ...state.variants };
    const lines = { ...state.lines };
    delete repertoires[repertoireId];

    for (const variant of Object.values(state.variants)) {
        if (variant.repertoireId !== repertoireId) continue;
        delete variants[variant.id];
        for (const lineId of variant.lineIds) delete lines[lineId];
    }

    return { ...state, repertoires, variants, lines };
}

export function updateOpeningPracticeSettings(
    state: OpeningsState,
    settings: Partial<OpeningsState["settings"]>,
): OpeningsState {
    return { ...state, settings: { ...state.settings, ...settings } };
}

export function recordOpeningMoveAttempt(
    state: OpeningsState,
    lineId: string,
    plyIndex: number,
    success: boolean,
    timeMs: number,
): OpeningsState {
    const line = state.lines[lineId];
    if (!line) return state;
    const key = String(plyIndex);
    const previous = line.moveProgress[key] ?? {
        attempts: 0,
        successes: 0,
        failures: 0,
        totalTimeMs: 0,
        lastAttemptAt: timestamp(),
    };
    const progress: OpeningMoveProgress = {
        attempts: previous.attempts + 1,
        successes: previous.successes + (success ? 1 : 0),
        failures: previous.failures + (success ? 0 : 1),
        totalTimeMs: previous.totalTimeMs + Math.max(0, timeMs),
        lastAttemptAt: timestamp(),
    };
    return {
        ...state,
        lines: {
            ...state.lines,
            [lineId]: { ...line, moveProgress: { ...line.moveProgress, [key]: progress } },
        },
    };
}

export function recordOpeningLineSession(
    state: OpeningsState,
    lineId: string,
    mistakes: number,
    timeMs: number,
): OpeningsState {
    const line = state.lines[lineId];
    if (!line) return state;
    return {
        ...state,
        lines: {
            ...state.lines,
            [lineId]: {
                ...line,
                session: {
                    attempts: line.session.attempts + 1,
                    completions: line.session.completions + 1,
                    flawless: line.session.flawless + (mistakes === 0 ? 1 : 0),
                    totalTimeMs: line.session.totalTimeMs + Math.max(0, timeMs),
                    lastAttemptAt: timestamp(),
                },
            },
        },
    };
}

export type OpeningProgressMetrics = {
    progress: number;
    difficulty: number;
    attempts: number;
};

export function getOpeningLineMetrics(line: OpeningLine): OpeningProgressMetrics {
    const moves = Object.values(line.moveProgress);
    const attempts = moves.reduce((sum, move) => sum + move.attempts, 0);
    if (attempts === 0) return { progress: 0, difficulty: 0, attempts: 0 };
    const progress =
        moves.reduce((sum, move) => sum + move.successes / Math.max(1, move.attempts), 0) /
        moves.length;
    const failures = moves.reduce((sum, move) => sum + move.failures, 0);
    const averageTimeMs = moves.reduce((sum, move) => sum + move.totalTimeMs, 0) / attempts;
    const difficulty = (failures / attempts) * 0.75 + Math.min(1, averageTimeMs / 12_000) * 0.25;
    return {
        progress: Math.round(progress * 100),
        difficulty: Math.round(difficulty * 100),
        attempts,
    };
}

function aggregateOpeningMetrics(metrics: OpeningProgressMetrics[]): OpeningProgressMetrics {
    const attempted = metrics.filter((metric) => metric.attempts > 0);
    if (attempted.length === 0) return { progress: 0, difficulty: 0, attempts: 0 };
    const attempts = attempted.reduce((sum, metric) => sum + metric.attempts, 0);
    return {
        progress: Math.round(
            attempted.reduce((sum, metric) => sum + metric.progress * metric.attempts, 0) /
                attempts,
        ),
        difficulty: Math.round(
            attempted.reduce((sum, metric) => sum + metric.difficulty * metric.attempts, 0) /
                attempts,
        ),
        attempts,
    };
}

export function getOpeningVariantMetrics(
    state: OpeningsState,
    variantId: string,
): OpeningProgressMetrics {
    const variant = state.variants[variantId];
    return aggregateOpeningMetrics(
        (variant?.lineIds ?? []).flatMap((lineId) => {
            const line = state.lines[lineId];
            return line ? [getOpeningLineMetrics(line)] : [];
        }),
    );
}

export function getOpeningRepertoireMetrics(
    state: OpeningsState,
    repertoireId: string,
): OpeningProgressMetrics {
    const repertoire = state.repertoires[repertoireId];
    return aggregateOpeningMetrics(
        (repertoire?.variantIds ?? [])
            .filter((variantId) => state.variants[variantId]?.contentType === "theory")
            .map((variantId) => getOpeningVariantMetrics(state, variantId)),
    );
}

export function automaticOpeningLineGrade(mistakes: number, timeMs: number, plyCount: number) {
    if (mistakes > 0) return mistakes / Math.max(1, plyCount) >= 0.25 ? (1 as const) : (2 as const);
    const averagePlyTime = timeMs / Math.max(1, Math.ceil(plyCount / 2));
    return averagePlyTime <= 4_000
        ? (4 as const)
        : averagePlyTime <= 10_000
          ? (3 as const)
          : (2 as const);
}

export function addEndgameSet(
    state: EndgamesState,
    name: string,
    description: string,
    records: ParsedTrainingRecord[],
    options: { origin?: EndgameSet["origin"] } = {},
): EndgamesState {
    const setId = areaId("endgame-set");
    const createdAt = timestamp();
    const positions = { ...state.positions };
    const positionIds = records.map((record, index) => {
        const id = areaId("endgame");
        positions[id] = {
            id,
            title: record.title || `Final ${index + 1}`,
            fen: record.fen,
            objective: record.endgameObjective ?? "unknown",
            studentColor: record.endgameStudentColor ?? inferEndgameStudentColor(record.fen),
            objectiveSource: record.endgameObjective ? "manual" : "pending",
            theme:
                options.origin === "bundled"
                    ? inferEndgameTheme(record.title, record.fen)
                    : endgameThemeFromFen(record.fen),
            sourcePgn: record.sourcePgn,
            studySource: record.studySource,
            progress: {
                attempts: 0,
                successes: 0,
                completed: false,
                totalTimeMs: 0,
                lastOutcome: null,
                lastPlayedAt: null,
                recognition: {
                    attempts: 0,
                    successes: 0,
                    failures: 0,
                    totalTimeMs: 0,
                    lastGuess: null,
                    lastCorrect: null,
                    lastAnsweredAt: null,
                },
            },
            createdAt,
        };
        return id;
    });

    return {
        ...state,
        positions,
        sets: {
            ...state.sets,
            [setId]: {
                id: setId,
                name,
                description,
                positionIds,
                origin: options.origin ?? "user",
                createdAt,
                updatedAt: createdAt,
            },
        },
    };
}

export function addEndgamePositionToSet(
    state: EndgamesState,
    setId: string,
    record: ParsedTrainingRecord,
): EndgamesState {
    const set = state.sets[setId];
    if (!set || set.origin !== "user") return state;
    const duplicate = set.positionIds.some((positionId) => {
        const source = state.positions[positionId]?.studySource;
        return (
            source &&
            record.studySource &&
            source.studyId === record.studySource.studyId &&
            source.chapterId === record.studySource.chapterId &&
            source.path.join(",") === record.studySource.path.join(",")
        );
    });
    if (duplicate) return state;

    const createdAt = timestamp();
    const id = areaId("endgame");
    return {
        ...state,
        positions: {
            ...state.positions,
            [id]: {
                id,
                title: record.title,
                fen: record.fen,
                objective: record.endgameObjective ?? "unknown",
                studentColor: record.endgameStudentColor ?? inferEndgameStudentColor(record.fen),
                objectiveSource: record.endgameObjective ? "manual" : "pending",
                theme: endgameThemeFromFen(record.fen),
                sourcePgn: record.sourcePgn,
                studySource: record.studySource,
                progress: {
                    attempts: 0,
                    successes: 0,
                    completed: false,
                    totalTimeMs: 0,
                    lastOutcome: null,
                    lastPlayedAt: null,
                    recognition: {
                        attempts: 0,
                        successes: 0,
                        failures: 0,
                        totalTimeMs: 0,
                        lastGuess: null,
                        lastCorrect: null,
                        lastAnsweredAt: null,
                    },
                },
                createdAt,
            },
        },
        sets: {
            ...state.sets,
            [setId]: {
                ...set,
                positionIds: [...set.positionIds, id],
                updatedAt: createdAt,
            },
        },
    };
}

export function installBundledEndgameSets(
    state: EndgamesState,
    bundles: Array<{ name: string; description: string; records: ParsedTrainingRecord[] }>,
    version: number,
): EndgamesState {
    if (state.bundledContentVersion >= version) return state;

    const previousBundledSets = Object.values(state.sets).filter((set) => set.origin === "bundled");
    const refreshedSetIds = new Set<string>();
    let next: EndgamesState = {
        ...state,
        sets: { ...state.sets },
        positions: { ...state.positions },
    };

    for (const bundle of bundles) {
        const existingSet = previousBundledSets.find(
            (set) =>
                !refreshedSetIds.has(set.id) &&
                set.positionIds.length === bundle.records.length &&
                set.positionIds.every(
                    (positionId, index) =>
                        next.positions[positionId]?.fen === bundle.records[index]?.fen,
                ),
        );

        if (!existingSet) {
            next = addEndgameSet(next, bundle.name, bundle.description, bundle.records, {
                origin: "bundled",
            });
            continue;
        }

        refreshedSetIds.add(existingSet.id);
        for (const [index, positionId] of existingSet.positionIds.entries()) {
            const current = next.positions[positionId];
            const record = bundle.records[index];
            if (!current || !record) continue;
            next.positions[positionId] = {
                ...current,
                title: record.title || current.title,
                fen: record.fen,
                objective: record.endgameObjective ?? current.objective,
                studentColor: record.endgameStudentColor ?? current.studentColor,
                objectiveSource: record.endgameObjective ? "manual" : current.objectiveSource,
                theme: inferEndgameTheme(record.title, record.fen),
                sourcePgn: record.sourcePgn,
            };
        }
        next.sets[existingSet.id] = {
            ...existingSet,
            name: bundle.name,
            description: bundle.description,
            updatedAt: timestamp(),
        };
    }

    const staleSetIds = new Set(
        previousBundledSets.filter((set) => !refreshedSetIds.has(set.id)).map((set) => set.id),
    );
    const stalePositionIds = previousBundledSets
        .filter((set) => staleSetIds.has(set.id))
        .flatMap((set) => set.positionIds);
    for (const setId of staleSetIds) delete next.sets[setId];
    const referencedPositionIds = new Set(
        Object.values(next.sets).flatMap((set) => set.positionIds),
    );
    for (const positionId of stalePositionIds) {
        if (!referencedPositionIds.has(positionId)) delete next.positions[positionId];
    }

    return { ...next, bundledContentVersion: version };
}

export function updateEndgameObjective(
    state: EndgamesState,
    positionId: string,
    objective: TrainingObjective,
    source: "tablebase" | "stockfish" | "manual",
    category?: string,
): EndgamesState {
    const position = state.positions[positionId];
    if (!position) return state;
    return {
        ...state,
        positions: {
            ...state.positions,
            [positionId]: { ...position, objective, objectiveSource: source, category },
        },
    };
}

export function updateEndgameStudentColor(
    state: EndgamesState,
    positionId: string,
    studentColor: EndgameStudentColor,
): EndgamesState {
    const position = state.positions[positionId];
    if (!position) return state;
    return {
        ...state,
        positions: {
            ...state.positions,
            [positionId]: { ...position, studentColor },
        },
    };
}

/**
 * Stores an objective calculated from the position. One written in the PGN is not overwritten
 * when they disagree: the disagreement is kept so the user can accept the calculated one.
 */
export function applyComputedEndgameObjective(
    state: EndgamesState,
    positionId: string,
    objective: TrainingObjective,
    source: "tablebase" | "stockfish",
    category?: string,
): EndgamesState {
    const position = state.positions[positionId];
    if (!position || objective === "unknown") return state;
    const keepsWritten =
        position.objectiveSource === "manual" &&
        position.objective !== "unknown" &&
        position.objective !== objective;
    const next: EndgamePosition = keepsWritten
        ? { ...position, computedObjective: objective, computedSource: source }
        : {
              ...position,
              objective,
              objectiveSource: source,
              category,
              computedObjective: undefined,
              computedSource: undefined,
          };
    return { ...state, positions: { ...state.positions, [positionId]: next } };
}

export function acceptComputedEndgameObjective(
    state: EndgamesState,
    positionId: string,
): EndgamesState {
    const position = state.positions[positionId];
    if (!position?.computedObjective || !position.computedSource) return state;
    return {
        ...state,
        positions: {
            ...state.positions,
            [positionId]: {
                ...position,
                objective: position.computedObjective,
                objectiveSource: position.computedSource,
                computedObjective: undefined,
                computedSource: undefined,
            },
        },
    };
}

/** Adds imported records to an existing user set. */
export function addEndgameRecordsToSet(
    state: EndgamesState,
    setId: string,
    records: ParsedTrainingRecord[],
): EndgamesState {
    const target = state.sets[setId];
    if (!target || target.origin !== "user") return state;
    const temporary = addEndgameSet(state, target.name, target.description, records);
    const addedSet = Object.values(temporary.sets).find((set) => !state.sets[set.id]);
    if (!addedSet) return state;
    const sets = { ...temporary.sets };
    delete sets[addedSet.id];
    sets[setId] = {
        ...target,
        positionIds: [...target.positionIds, ...addedSet.positionIds],
        updatedAt: timestamp(),
    };
    return { ...temporary, sets };
}

export function recordBasicMateAttempt(
    state: EndgamesState,
    mateId: BasicMateId,
    input: { success: boolean; timeMs: number },
): EndgamesState {
    const previous = state.basicMates?.[mateId] ?? {
        attempts: 0,
        successes: 0,
        bestTimeMs: null,
        lastTimeMs: null,
        lastPlayedAt: null,
    };
    const timeMs = Math.max(0, Math.round(input.timeMs));
    return {
        ...state,
        basicMates: {
            ...state.basicMates,
            [mateId]: {
                attempts: previous.attempts + 1,
                successes: previous.successes + (input.success ? 1 : 0),
                bestTimeMs: input.success
                    ? previous.bestTimeMs === null
                        ? timeMs
                        : Math.min(previous.bestTimeMs, timeMs)
                    : previous.bestTimeMs,
                lastTimeMs: input.success ? timeMs : previous.lastTimeMs,
                lastPlayedAt: timestamp(),
            },
        },
    };
}

export function isEndgameObjectiveMet(
    objective: TrainingObjective,
    outcome: "1-0" | "0-1" | "1/2-1/2" | "*",
    studentColor: "white" | "black",
): boolean | null {
    if (objective === "unknown" || outcome === "*") return null;
    const studentWon =
        (studentColor === "white" && outcome === "1-0") ||
        (studentColor === "black" && outcome === "0-1");
    const actual = studentWon ? 2 : outcome === "1/2-1/2" ? 1 : 0;
    const expected = objective === "win" ? 2 : objective === "draw" ? 1 : 0;
    return actual >= expected;
}

export function endgameOutcomeGuessFromObjective(
    objective: TrainingObjective,
    studentColor: EndgameStudentColor,
): EndgameOutcomeGuess | null {
    if (objective === "unknown") return null;
    if (objective === "draw") return "draw";
    if (objective === "win") return studentColor;
    return oppositeEndgameColor(studentColor);
}

export function recordEndgameRecognitionAttempt(
    state: EndgamesState,
    positionId: string,
    input: {
        guess: EndgameOutcomeGuess | null;
        timeMs: number;
    },
): EndgamesState {
    const position = state.positions[positionId];
    if (!position) return state;
    const expected = endgameOutcomeGuessFromObjective(position.objective, position.studentColor);
    if (!expected) return state;
    const correct = input.guess === expected;
    return {
        ...state,
        positions: {
            ...state.positions,
            [positionId]: {
                ...position,
                progress: {
                    ...position.progress,
                    recognition: {
                        attempts: position.progress.recognition.attempts + 1,
                        successes: position.progress.recognition.successes + (correct ? 1 : 0),
                        failures: position.progress.recognition.failures + (correct ? 0 : 1),
                        totalTimeMs:
                            position.progress.recognition.totalTimeMs + Math.max(0, input.timeMs),
                        lastGuess: input.guess,
                        lastCorrect: correct,
                        lastAnsweredAt: timestamp(),
                    },
                },
            },
        },
    };
}

export function recordEndgameAttempt(
    state: EndgamesState,
    positionId: string,
    input: {
        outcome: "1-0" | "0-1" | "1/2-1/2" | "*";
        success: boolean | null;
        timeMs: number;
    },
): EndgamesState {
    const position = state.positions[positionId];
    if (!position) return state;
    return {
        ...state,
        positions: {
            ...state.positions,
            [positionId]: {
                ...position,
                progress: {
                    attempts: position.progress.attempts + 1,
                    successes: position.progress.successes + (input.success ? 1 : 0),
                    completed: position.progress.completed || input.success === true,
                    totalTimeMs: position.progress.totalTimeMs + Math.max(0, input.timeMs),
                    lastOutcome: input.outcome,
                    lastPlayedAt: timestamp(),
                    recognition: position.progress.recognition,
                },
            },
        },
    };
}

export function isEndgamePositionCompleted(position: EndgamePosition): boolean {
    return (
        position.progress.completed &&
        position.progress.attempts > 0 &&
        position.progress.successes > 0
    );
}

export function deleteEndgameSet(state: EndgamesState, setId: string): EndgamesState {
    const set = state.sets[setId];
    if (!set || set.origin === "bundled") return state;
    const sets = { ...state.sets };
    const positions = { ...state.positions };
    delete sets[setId];
    set.positionIds.forEach((positionId) => delete positions[positionId]);
    return { ...state, sets, positions };
}

export function getEndgameSetProgress(state: EndgamesState, setId: string) {
    const set = state.sets[setId];
    const positions = (set?.positionIds ?? []).flatMap((id) => {
        const position = state.positions[id];
        return position ? [position] : [];
    });
    const completed = positions.filter(isEndgamePositionCompleted).length;
    return {
        total: positions.length,
        completed,
        attempted: positions.filter((position) => position.progress.attempts > 0).length,
        percent: positions.length > 0 ? Math.round((completed / positions.length) * 100) : 0,
    };
}

export function getTacticsSetProgress(state: TacticsState, setId: string) {
    const set = state.sets[setId];
    if (!set) {
        return { total: 0, attempted: 0, completed: 0, correct: 0, incorrect: 0, percent: 0 };
    }
    const attempts = state.attempts.filter((attempt) => attempt.setId === setId);
    const total = getTacticsSetSize(set);
    const completed = new Set(
        attempts
            .filter((attempt) => attempt.outcome === "correct")
            .map((attempt) => attempt.exerciseId),
    ).size;
    return {
        total,
        attempted: new Set(attempts.map((attempt) => attempt.exerciseId)).size,
        completed,
        correct: attempts.filter((attempt) => attempt.outcome === "correct").length,
        incorrect: attempts.filter((attempt) => attempt.outcome === "incorrect").length,
        percent: total > 0 ? Math.round((completed / total) * 100) : 0,
    };
}
