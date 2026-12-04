import type { Engine, LocalEngine } from "./engines";
import { isDscEngine, isMaiaEngine } from "./humanBots";
import { isManagedMaia } from "./managedMaia";

/**
 * How much Onyx prefers a Maia entry: the managed installation first (Onyx installs, verifies and
 * repairs it), then an entry that points to the managed files without being marked as such (a copy
 * left by an older version), then any other Maia (one added by hand), and DSC last.
 */
function rank(engine: LocalEngine): number {
    if (engine.managed?.provider === "onyx" && engine.managed.kind === "maia3") return 0;
    if (isManagedMaia(engine)) return 1;
    if (isDscEngine(engine)) return 3;
    return 2;
}

/**
 * The installed Maia engines, most preferred first; the order among equals is kept. Nothing is
 * removed: other entries stay listed and can still be chosen by hand. DSC engines are left out
 * unless `includeDsc` (then listed last): their strength scale differs from Maia's and they need
 * the position's history, so no feature picks them by itself yet.
 */
export function maiaEnginesByPreference(
    engines: readonly Engine[] | null | undefined,
    {
        requireLoaded = false,
        includeDsc = false,
    }: { requireLoaded?: boolean; includeDsc?: boolean } = {},
): LocalEngine[] {
    return (engines ?? [])
        .filter(
            (engine): engine is LocalEngine =>
                engine.type === "local" &&
                Boolean(engine.path) &&
                isMaiaEngine(engine) &&
                (includeDsc || !isDscEngine(engine)) &&
                (!requireLoaded || Boolean(engine.loaded)),
        )
        .map((engine, index) => ({ engine, index }))
        .sort((a, b) => rank(a.engine) - rank(b.engine) || a.index - b.index)
        .map(({ engine }) => engine);
}

/**
 * The Maia the app uses when nobody chose one: the managed installation when there is one.
 *
 * `loaded` only says whether an engine runs in the analysis panel. Turning Maia off there (it
 * gives no analysis) must not make it "not installed" for bots or training, so features that
 * play with Maia leave `requireLoaded` off.
 */
export function preferredMaia(
    engines: readonly Engine[] | null | undefined,
    options: { requireLoaded?: boolean; includeDsc?: boolean } = {},
): LocalEngine | null {
    return maiaEnginesByPreference(engines, options)[0] ?? null;
}

/**
 * Stockfish (or another objective local engine) for checks and the best defense; never Maia or
 * DSC. An engine switched on in the analysis panel comes first, but one switched off still counts:
 * that switch is about the panel, not about whether the engine is installed.
 */
export function findObjectiveEngine(
    engines: readonly Engine[] | null | undefined,
): LocalEngine | null {
    const local = (engines ?? []).filter(
        (engine): engine is LocalEngine =>
            engine.type === "local" && Boolean(engine.path) && !isMaiaEngine(engine),
    );
    const pick = (candidates: LocalEngine[]) =>
        candidates.find((engine) => /stockfish/i.test(engine.name)) ?? candidates[0] ?? null;
    return pick(local.filter((engine) => Boolean(engine.loaded))) ?? pick(local);
}
