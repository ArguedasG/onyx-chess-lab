/**
 * The human model a catalog bot plays with (plan "modelos humanos v2", step 5). By default
 * ("Automático") Onyx picks DSC-79M when it is installed, at the rating that makes it play like
 * the bot's level (`botModelScale.ts`), and Maia 3 5M otherwise; in Engines the user can fix one.
 */
import type { LocalEngine } from "./engines";
import { isDscEngine, isMaiaEngine } from "./humanBots";
import { BOT_MODELS, type BotModel } from "./botModelScale";

export type { BotModel };
import { humanModelEngines } from "./preparation/humanModels";

export const BOT_MODEL_CHOICES = ["auto", ...BOT_MODELS] as const;
export type BotModelChoice = (typeof BOT_MODEL_CHOICES)[number];

export function isBotModelChoice(value: unknown): value is BotModelChoice {
    return BOT_MODEL_CHOICES.includes(value as BotModelChoice);
}

export type ResolvedBotModel = {
    model: BotModel;
    engine: LocalEngine;
    /** Chosen by Onyx ("Automático"), not fixed by the user. */
    automatic: boolean;
    /** The user fixed DSC but it is not installed: Maia plays instead. */
    fallback: boolean;
};

/**
 * The model and engine a catalog bot plays with. `selectedMaia` is the Maia chosen for the game,
 * used when the bot plays with Maia; without one, Onyx's own Maia installation.
 */
export function resolveBotModel(
    engines: readonly LocalEngine[] | null | undefined,
    choice: BotModelChoice,
    selectedMaia?: LocalEngine | null,
): ResolvedBotModel | null {
    const models = humanModelEngines(engines);
    const dsc = models.get("dsc-79m");
    const maia =
        selectedMaia && isMaiaEngine(selectedMaia) && !isDscEngine(selectedMaia)
            ? selectedMaia
            : models.get("maia3");
    if (choice !== "maia3" && dsc) {
        return { model: "dsc-79m", engine: dsc, automatic: choice === "auto", fallback: false };
    }
    if (maia) {
        return {
            model: "maia3",
            engine: maia,
            automatic: choice === "auto",
            fallback: choice === "dsc-79m",
        };
    }
    return null;
}
