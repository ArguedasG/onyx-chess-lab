import { Group, Paper, Select, Text } from "@mantine/core";
import { useAtom, useAtomValue } from "jotai";
import { useTranslation } from "react-i18next";
import { botModelChoiceAtom, enginesAtom } from "@/state/atoms";
import { type BotModelChoice, isBotModelChoice, resolveBotModel } from "@/utils/botModel";
import type { LocalEngine } from "@/utils/engines";
import { humanModelEngines } from "@/utils/preparation/humanModels";

/**
 * "Human model" of the catalog bots: automatic by default (DSC when installed, Maia 3 otherwise);
 * advanced users can fix one. Twins keep their own model, chosen per profile.
 */
export function HumanModelSetting() {
  const { t } = useTranslation();
  const engines = useAtomValue(enginesAtom);
  const [choice, setChoice] = useAtom(botModelChoiceAtom);
  const local = (engines ?? []).filter((engine): engine is LocalEngine => engine.type === "local");
  const installed = humanModelEngines(local);
  if (!installed.has("maia3")) return null;

  const automatic = resolveBotModel(local, "auto");
  const autoName =
    automatic?.model === "dsc-79m"
      ? t("Engines.HumanModel.Dsc", "DSC (high accuracy)")
      : t("Engines.HumanModel.Maia", "Maia 3");
  const data: { value: BotModelChoice; label: string; disabled?: boolean }[] = [
    {
      value: "auto",
      label: t("Engines.HumanModel.Auto", "Automatic (recommended): {{model}}", {
        model: autoName,
      }),
    },
    { value: "maia3", label: t("Engines.HumanModel.Maia", "Maia 3") },
    {
      value: "dsc-79m",
      label: installed.has("dsc-79m")
        ? t("Engines.HumanModel.Dsc", "DSC (high accuracy)")
        : t("Engines.HumanModel.DscMissing", "DSC (needs the Complete installation)"),
      disabled: !installed.has("dsc-79m") && choice !== "dsc-79m",
    },
  ];
  return (
    <Paper withBorder mx="md" px="md" py="xs">
      <Group justify="space-between" align="center" wrap="wrap" gap="sm">
        <div style={{ flex: 1, minWidth: 240 }}>
          <Text fw={600} size="sm">
            {t("Engines.HumanModel.Title", "Human model of the bots")}
          </Text>
          <Text size="xs" c="dimmed">
            {t(
              "Engines.HumanModel.Desc",
              "The model the catalog bots play with. Automatic uses the most realistic one installed, at the rating that keeps each bot at its level. Twins choose theirs in each profile.",
            )}
          </Text>
        </div>
        <Select
          size="xs"
          w={300}
          allowDeselect={false}
          aria-label={t("Engines.HumanModel.Title", "Human model of the bots")}
          data={data}
          value={choice}
          onChange={(value) => isBotModelChoice(value) && setChoice(value)}
        />
      </Group>
    </Paper>
  );
}
