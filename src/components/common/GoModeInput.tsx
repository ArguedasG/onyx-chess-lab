import { Box, Group, NumberInput, Select } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { match } from "ts-pattern";
import type { GoMode } from "@/bindings";
import TimeInput from "./TimeInput";

function GoModeInput({
  goMode,
  setGoMode,
  gameMode,
  fill = false,
}: {
  goMode: GoMode | null;
  setGoMode: (v: GoMode) => void;
  gameMode?: boolean;
  /** Both fields share the full width, and go one under the other when it is not enough. */
  fill?: boolean;
}) {
  const { t } = useTranslation();

  const timeTypes = ["Time", "Depth", "Nodes"];
  if (!gameMode) {
    timeTypes.push("Infinite");
  }

  const amount = match(goMode || { t: "Infinite" })
    .with({ t: "Depth" }, (v) => (
      <NumberInput
        min={1}
        value={v.c}
        onChange={(v) => setGoMode({ t: "Depth", c: typeof v === "number" ? v : 1 })}
      />
    ))
    .with({ t: "Nodes" }, (v) => (
      <NumberInput
        min={1}
        value={v.c}
        onChange={(v) => setGoMode({ t: "Nodes", c: typeof v === "number" ? v : 1 })}
      />
    ))
    .with({ t: "Time" }, (v) => <TimeInput value={v.c} setValue={setGoMode} />)
    .otherwise(() => null);

  return (
    <Group wrap={fill ? "wrap" : "nowrap"} gap={fill ? "xs" : undefined}>
      <Select
        flex={fill ? "1 1 8rem" : undefined}
        data={timeTypes.map((v) => ({ value: v, label: t(`GoMode.${v}`) }))}
        value={goMode?.t || (gameMode ? "Time" : "Infinite")}
        onChange={(v) => {
          const newGo = match<string | null, GoMode>(v)
            .with("Depth", () => ({ t: "Depth", c: 20 }))
            .with("Nodes", () => ({ t: "Nodes", c: 1000000 }))
            .with("Time", () => ({ t: "Time", c: 8000 }))
            .otherwise(() => ({ t: "Infinite" }));

          setGoMode(newGo);
        }}
      />
      {fill && amount ? (
        <Box flex="1 1 6.5rem" miw={0}>
          {amount}
        </Box>
      ) : (
        amount
      )}
    </Group>
  );
}

export default GoModeInput;
