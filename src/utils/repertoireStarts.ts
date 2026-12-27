/**
 * Openings to start a repertoire from ("Quick start" in the Build tab), in SAN from the initial
 * position. The interface translates the names with `RepertoireStart.<id>`.
 */
export type RepertoireStart = { id: string; name: string; moves: string };

export const WHITE_STARTS: readonly RepertoireStart[] = [
    { id: "italian", name: "Italian Game", moves: "e4 e5 Nf3 Nc6 Bc4" },
    { id: "ruy", name: "Ruy Lopez", moves: "e4 e5 Nf3 Nc6 Bb5" },
    { id: "scotch", name: "Scotch Game", moves: "e4 e5 Nf3 Nc6 d4" },
    { id: "vienna", name: "Vienna Game", moves: "e4 e5 Nc3" },
    { id: "queens-gambit", name: "Queen's Gambit", moves: "d4 d5 c4" },
    { id: "catalan", name: "Catalan", moves: "d4 Nf6 c4 e6 g3" },
    { id: "london", name: "London System", moves: "d4 d5 Bf4" },
    { id: "english", name: "English Opening", moves: "c4" },
];

export const BLACK_STARTS_E4: readonly RepertoireStart[] = [
    { id: "open-games", name: "Open Games", moves: "e4 e5" },
    { id: "najdorf", name: "Najdorf", moves: "e4 c5 Nf3 d6 d4 cxd4 Nxd4 Nf6 Nc3 a6" },
    { id: "sicilian", name: "Sicilian Defense", moves: "e4 c5" },
    { id: "french", name: "French Defense", moves: "e4 e6 d4 d5" },
    { id: "caro-kann", name: "Caro-Kann", moves: "e4 c6 d4 d5" },
    { id: "scandinavian", name: "Scandinavian", moves: "e4 d5" },
];

export const BLACK_STARTS_D4: readonly RepertoireStart[] = [
    { id: "kings-indian", name: "King's Indian", moves: "d4 Nf6 c4 g6 Nc3 Bg7" },
    { id: "nimzo", name: "Nimzo-Indian", moves: "d4 Nf6 c4 e6 Nc3 Bb4" },
    { id: "qgd", name: "Queen's Gambit Declined", moves: "d4 d5 c4 e6" },
    { id: "slav", name: "Slav Defense", moves: "d4 d5 c4 c6" },
    { id: "grunfeld", name: "Grünfeld Defense", moves: "d4 Nf6 c4 g6 Nc3 d5" },
    { id: "dutch", name: "Dutch Defense", moves: "d4 f5" },
];
