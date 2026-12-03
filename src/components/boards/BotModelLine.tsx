import { Alert, Anchor, Text } from "@mantine/core";
import { IconSparkles } from "@tabler/icons-react";
import { useAtom, useAtomValue } from "jotai";
import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useOpenEngineSetup } from "@/hooks/useRecommendedEngines";
import { botCompleteHintDismissedAtom, botModelChoiceAtom, enginesAtom } from "@/state/atoms";
import { type ResolvedBotModel, resolveBotModel } from "@/utils/botModel";
import type { LocalEngine } from "@/utils/engines";
import { isManagedMaia } from "@/utils/managedMaia";

/** The model and engine a catalog bot will play with, given the Maia chosen for it. */
export function useBotModel(selected: LocalEngine | null | undefined): ResolvedBotModel | null {
  const engines = useAtomValue(enginesAtom);
  const choice = useAtomValue(botModelChoiceAtom);
  return useMemo(
    () =>
      resolveBotModel(
        (engines ?? []).filter((engine): engine is LocalEngine => engine.type === "local"),
        choice,
        selected,
      ),
    [engines, choice, selected],
  );
}

/**
 * A discreet line with the human model of a catalog bot and, when it plays with Maia only because
 * the Complete installation is missing, a small hint the user can close for good.
 */
export function BotModelLine({ selected }: { selected: LocalEngine | null | undefined }) {
  const { t } = useTranslation();
  const resolved = useBotModel(selected);
  const engines = useAtomValue(enginesAtom);
  const choice = useAtomValue(botModelChoiceAtom);
  const [dismissed, setDismissed] = useAtom(botCompleteHintDismissedAtom);
  const openSetup = useOpenEngineSetup();
  if (!resolved) return null;

  const managedMaia = (engines ?? []).some(
    (engine) => engine.type === "local" && isManagedMaia(engine),
  );
  const upgradeHint = resolved.model === "maia3" && choice === "auto" && managedMaia && !dismissed;
  return (
    <>
      <Text size="xs" c="dimmed">
        {resolved.model === "dsc-79m"
          ? t("HumanBots.Model.Dsc", "Human model: DSC (high accuracy)")
          : t("HumanBots.Model.Maia", "Human model: Maia 3")}
        {!resolved.automatic &&
          !resolved.fallback &&
          ` · ${t("HumanBots.Model.Fixed", "fixed in Engines")}`}
      </Text>
      {resolved.fallback && (
        <Text size="xs" c="yellow">
          {t(
            "HumanBots.Model.DscMissing",
            "DSC is fixed in Engines but not installed: Maia 3 plays.",
          )}
        </Text>
      )}
      {upgradeHint && (
        <Alert
          variant="light"
          color="blue"
          p="xs"
          icon={<IconSparkles size={16} />}
          withCloseButton
          closeButtonLabel={t("Common.Close", "Close")}
          onClose={() => setDismissed(true)}
        >
          <Text size="xs">
            {t(
              "HumanBots.Model.CompleteHint",
              "This bot is more realistic with the Complete installation.",
            )}{" "}
            <Anchor size="xs" component="button" type="button" onClick={() => openSetup("maia")}>
              {t("HumanBots.Model.CompleteHow", "See how")}
            </Anchor>
          </Text>
        </Alert>
      )}
    </>
  );
}
