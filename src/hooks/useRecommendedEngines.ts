import { notifications } from "@mantine/notifications";
import { atom, useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useEffect } from "react";
import { useTranslation } from "react-i18next";
import { commands, type ManagedAddon } from "@/bindings";
import { getEnginesDir } from "@/utils/directories";
import { enginesAtom } from "@/state/atoms";
import {
    downloadCatalogEngine,
    findCatalogStockfish,
    installManagedAddonEngine,
    installManagedMaiaEngine,
    RECOMMENDED_STOCKFISH_PROGRESS_ID,
    withManagedAddon,
    withManagedMaia,
} from "@/utils/engineSetup";
import type { LocalEngine } from "@/utils/engines";
import { usePlatform } from "@/utils/files";
import { isDscEngine, isMaiaEngine } from "@/utils/humanBots";
import {
    isManagedAddon,
    isManagedMaia,
    MANAGED_ADDONS,
    MANAGED_MAIA_PROGRESS_ID,
    managedAddonProgressId,
    supportsManagedMaia,
} from "@/utils/managedMaia";

export type RecommendedEngine = "stockfish" | "maia";
/** What the setup installs: the two engines and the optional models of the Complete installation. */
type SetupItem = RecommendedEngine | "extras";
type Step = "idle" | "installing" | "error";

/**
 * The two installations offered to a new user, in plain words: "basic" is Maia 3 5M; "complete"
 * adds the optional models (DSC-79M and Maia 3 79M), about 600 MB more.
 */
export type MaiaPlan = "basic" | "complete";

/** Free space (MB) from which the Complete installation is recommended; it needs ~2.1 GB to install. */
export const COMPLETE_RECOMMENDED_FREE_MB = 5000;

/** Kept outside the components so an installation survives closing the dialog or changing page. */
const setupStateAtom = atom<Record<SetupItem, Step>>({
    stockfish: "idle",
    maia: "idle",
    extras: "idle",
});

/** Why the last installation of each engine failed, shown under it until the next attempt. */
const setupErrorAtom = atom<Record<SetupItem, string | null>>({
    stockfish: null,
    maia: null,
    extras: null,
});

/** The installation the user picked; null until they pick one (the recommendation applies). */
const maiaPlanAtom = atom<MaiaPlan | null>(null);

/**
 * Set once the Complete installation was asked for, so its optional models count as missing until
 * they are installed. Before that they do not: whoever installed Maia earlier is not asked again.
 */
const completeRequestedAtom = atom(false);

/** The optional model being installed right now, for its progress bar. */
const currentAddonAtom = atom<ManagedAddon>(MANAGED_ADDONS[0]);

/** Free space where Maia is installed: undefined until asked, null if the system does not say. */
const freeSpaceAtom = atom<number | null | undefined>(undefined);

/** True when Onyx's managed Maia 3 installation exists on disk but needs repair (e.g. after migration). */
export const maiaNeedsRepairAtom = atom<boolean>(false);

/** True when that repair is for an installation that never finished, not one that was moved. */
export const maiaRepairInterruptedAtom = atom<boolean>(false);

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Stockfish and Maia 3, the two engines most of Onyx relies on, installed in one step. */
export function useRecommendedEngines() {
    const { t } = useTranslation();
    const { os } = usePlatform();
    const [engines, setEngines] = useAtom(enginesAtom);
    const [state, setState] = useAtom(setupStateAtom);
    const [errors, setErrors] = useAtom(setupErrorAtom);
    const [maiaNeedsRepair, setMaiaNeedsRepair] = useAtom(maiaNeedsRepairAtom);
    const [chosenPlan, setPlan] = useAtom(maiaPlanAtom);
    const [completeRequested, setCompleteRequested] = useAtom(completeRequestedAtom);
    const [currentAddon, setCurrentAddon] = useAtom(currentAddonAtom);
    const [freeSpaceMb, setFreeSpaceMb] = useAtom(freeSpaceAtom);
    const local = (engines ?? []).filter(
        (e): e is LocalEngine => e.type === "local" && Boolean(e.path),
    );
    const hasStockfish = local.some((e) => /stockfish/i.test(e.name) && !isMaiaEngine(e));
    const hasMaia = hasUsableMaia(local) && !maiaNeedsRepair;
    // Elsewhere (for example Linux on ARM) Maia is set up by hand.
    const maiaAvailable = supportsManagedMaia(os);
    const missingAddons = MANAGED_ADDONS.filter(
        (addon) => !local.some((e) => isManagedAddon(e, addon)),
    );
    const extrasInstalled = missingAddons.length === 0;
    // The optional models go into the managed installation; a Maia added by hand has none.
    const hasManagedMaia = local.some((e) => isManagedMaia(e));

    // The choice between the two installations is offered only before Maia is installed.
    const choosingPlan = maiaAvailable && !hasMaia && !maiaNeedsRepair;
    useEffect(() => {
        if (!choosingPlan || freeSpaceMb !== undefined) return;
        void (async () => {
            const result = await commands.getManagedMaiaFreeSpace(await getEnginesDir());
            setFreeSpaceMb(result.status === "ok" ? result.data : null);
        })();
    }, [choosingPlan, freeSpaceMb, setFreeSpaceMb]);
    const recommendedPlan: MaiaPlan =
        freeSpaceMb != null && freeSpaceMb >= COMPLETE_RECOMMENDED_FREE_MB ? "complete" : "basic";
    const plan = chosenPlan ?? recommendedPlan;
    /** Whether the optional models belong to what is being (or about to be) installed. */
    const wantsExtras =
        maiaAvailable && (completeRequested || (choosingPlan && plan === "complete"));

    const setStep = useCallback(
        (engine: SetupItem, step: Step, error: string | null = null) => {
            setState((current) => ({ ...current, [engine]: step }));
            setErrors((current) => ({ ...current, [engine]: error }));
        },
        [setErrors, setState],
    );

    const installStockfish = useCallback(async () => {
        if (!os) return;
        setStep("stockfish", "installing");
        try {
            const entry = await findCatalogStockfish(os);
            if (!entry) throw new Error(t("EngineSetup.StockfishMissing"));
            const installed = await downloadCatalogEngine(entry, RECOMMENDED_STOCKFISH_PROGRESS_ID);
            setEngines(async (prev) => [...(await prev), installed]);
            setStep("stockfish", "idle");
        } catch (error) {
            await commands.clearProgress(RECOMMENDED_STOCKFISH_PROGRESS_ID);
            setStep("stockfish", "error", errorMessage(error));
            notifications.show({
                color: "red",
                title: t("EngineSetup.StockfishFailed"),
                message: errorMessage(error),
            });
        }
    }, [os, setEngines, setStep, t]);

    const installMaia = useCallback(async (): Promise<boolean> => {
        setStep("maia", "installing");
        try {
            const existing = (engines ?? []).find(
                (e): e is LocalEngine => e.type === "local" && isManagedMaia(e),
            );
            const { engine } = await installManagedMaiaEngine(existing?.id);
            setEngines(async (prev) => withManagedMaia(await prev, engine));
            setMaiaNeedsRepair(false);
            setStep("maia", "idle");
            return true;
        } catch (error) {
            await commands.clearProgress(MANAGED_MAIA_PROGRESS_ID);
            const message = errorMessage(error);
            setStep("maia", "error", message);
            notifications.show(
                message.toLowerCase().includes("cancelled")
                    ? { color: "yellow", message: t("Engines.ManagedMaia.Cancelled") }
                    : { color: "red", title: t("Engines.ManagedMaia.InstallFailed"), message },
            );
            return false;
        }
    }, [engines, setEngines, setMaiaNeedsRepair, setStep, t]);

    /** Installs the optional models still missing, one after the other. */
    const installExtras = useCallback(async () => {
        setStep("extras", "installing");
        let addon = missingAddons[0];
        try {
            for (addon of missingAddons) {
                setCurrentAddon(addon);
                const kind = addon;
                const existing = local.find((e) => isManagedAddon(e, kind));
                const entry = await installManagedAddonEngine(addon, existing?.id);
                setEngines(async (prev) => withManagedAddon(await prev, entry));
            }
            setStep("extras", "idle");
        } catch (error) {
            if (addon) await commands.clearProgress(managedAddonProgressId(addon));
            const message = errorMessage(error);
            setStep("extras", "error", message);
            notifications.show(
                message.toLowerCase().includes("cancelled")
                    ? { color: "yellow", message: t("EngineSetup.ExtrasCancelled") }
                    : { color: "red", title: t("EngineSetup.ExtrasFailed"), message },
            );
        }
    }, [local, missingAddons, setCurrentAddon, setEngines, setStep, t]);

    /**
     * Installs what is missing: Stockfish first (one minute), then Maia (several minutes), then, for
     * the Complete installation, its optional models.
     */
    const installMissing = useCallback(async () => {
        if (wantsExtras) setCompleteRequested(true);
        if (!hasStockfish && state.stockfish !== "installing") await installStockfish();
        let maiaReady = hasMaia;
        if (maiaAvailable && (!hasMaia || maiaNeedsRepair) && state.maia !== "installing") {
            maiaReady = await installMaia();
        }
        if (wantsExtras && maiaReady && !extrasInstalled && state.extras !== "installing") {
            await installExtras();
        }
    }, [
        extrasInstalled,
        hasMaia,
        hasStockfish,
        installExtras,
        installMaia,
        installStockfish,
        maiaAvailable,
        maiaNeedsRepair,
        setCompleteRequested,
        state,
        wantsExtras,
    ]);

    /** Moves an existing installation to the Complete one, from the setup's own hint. */
    const upgradeToComplete = useCallback(async () => {
        setCompleteRequested(true);
        if (state.extras !== "installing") await installExtras();
    }, [installExtras, setCompleteRequested, state.extras]);

    return {
        os,
        hasStockfish,
        hasMaia,
        maiaNeedsRepair,
        maiaAvailable,
        state,
        errors,
        extrasInstalled,
        hasManagedMaia,
        wantsExtras,
        choosingPlan,
        plan,
        recommendedPlan,
        freeSpaceMb,
        setPlan,
        currentAddon,
        installing:
            state.stockfish === "installing" ||
            state.maia === "installing" ||
            state.extras === "installing",
        installStockfish,
        installMaia,
        installMissing,
        upgradeToComplete,
    };
}

/**
 * Whether one of these engines is a Maia the app can use by itself. DSC does not count: it is an
 * optional model of the managed installation, not a replacement for Maia.
 */
function hasUsableMaia(engines: LocalEngine[]): boolean {
    return engines.some((e) => isMaiaEngine(e) && !isDscEngine(e));
}

/**
 * Whether the engine setup dialog is open, so any notice can open it without changing page; a
 * engine name opens it with that engine first.
 */
export const engineSetupOpenAtom = atom<boolean | RecommendedEngine>(false);

export function useOpenEngineSetup() {
    const setOpen = useSetAtom(engineSetupOpenAtom);
    return useCallback((focus?: RecommendedEngine) => setOpen(focus ?? true), [setOpen]);
}

/** Whether Stockfish and (where Onyx can install it) Maia 3 are both installed. */
export function useRecommendedEnginesReady() {
    const engines = useAtomValue(enginesAtom);
    const maiaNeedsRepair = useAtomValue(maiaNeedsRepairAtom);
    const { os } = usePlatform();
    const local = (engines ?? []).filter(
        (e): e is LocalEngine => e.type === "local" && Boolean(e.path),
    );
    const hasStockfish = local.some((e) => /stockfish/i.test(e.name) && !isMaiaEngine(e));
    const hasMaia = hasUsableMaia(local) && !maiaNeedsRepair;
    return hasStockfish && (!supportsManagedMaia(os) || hasMaia);
}
