import {
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Box,
  Button,
  Group,
  List,
  Collapse,
  Paper,
  Progress,
  Radio,
  SimpleGrid,
  Stack,
  Text,
  ThemeIcon,
  Tooltip,
} from "@mantine/core";
import {
  IconAlertTriangle,
  IconBrain,
  IconCheck,
  IconCpu,
  IconDownload,
  IconPlus,
  IconSparkles,
  IconX,
} from "@tabler/icons-react";
import { useNavigate } from "@tanstack/react-router";
import { openUrl } from "@tauri-apps/plugin-opener";
import { type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { commands } from "@/bindings";
import { Modal } from "@/components/common/Modal";
import { useProgress } from "@/hooks/useProgress";
import {
  engineSetupOpenAtom,
  type MaiaPlan,
  maiaRepairInterruptedAtom,
  type RecommendedEngine,
  useRecommendedEngines,
} from "@/hooks/useRecommendedEngines";
import { RECOMMENDED_STOCKFISH_PROGRESS_ID } from "@/utils/engineSetup";
import { MANAGED_MAIA_PROGRESS_ID, managedAddonProgressId } from "@/utils/managedMaia";
import { useAtom, useAtomValue } from "jotai";

function EngineRow({
  icon,
  name,
  description,
  installed,
  needsRepair = false,
  installing,
  failed,
  error,
  progressId,
  onCancel,
}: {
  icon: ReactNode;
  name: string;
  description: string;
  installed: boolean;
  needsRepair?: boolean;
  installing: boolean;
  failed: boolean;
  /** Why the last attempt failed. */
  error?: string | null;
  progressId: string;
  onCancel?: () => void;
}) {
  const { t } = useTranslation();
  const { progress } = useProgress(progressId);
  return (
    <Paper withBorder radius="md" p="sm">
      <Group wrap="nowrap" align="flex-start" gap="sm">
        <ThemeIcon
          size={36}
          radius="md"
          variant="light"
          color={installed ? "teal" : needsRepair ? "yellow" : "gray"}
        >
          {icon}
        </ThemeIcon>
        <Box flex={1} miw={0}>
          <Group justify="space-between" wrap="nowrap" gap="xs">
            <Text fw={600} size="sm">
              {name}
            </Text>
            {installed ? (
              <Badge color="teal" variant="light" leftSection={<IconCheck size={12} />}>
                {t("Common.Installed")}
              </Badge>
            ) : installing ? (
              <Group gap={4} wrap="nowrap">
                <Badge color="blue" variant="light">
                  {progress > 0 ? `${Math.round(progress)} %` : t("EngineSetup.Installing")}
                </Badge>
                {onCancel && (
                  <Tooltip label={t("Common.Cancel")}>
                    <ActionIcon size="sm" variant="subtle" color="gray" onClick={onCancel}>
                      <IconX size={14} />
                    </ActionIcon>
                  </Tooltip>
                )}
              </Group>
            ) : failed ? (
              <Badge color="red" variant="light">
                {t("EngineSetup.Failed")}
              </Badge>
            ) : needsRepair ? (
              <Badge color="yellow" variant="light">
                {t("Engines.ManagedMaia.NeedsRepair")}
              </Badge>
            ) : (
              <Badge color="gray" variant="light">
                {t("EngineSetup.NotInstalled")}
              </Badge>
            )}
          </Group>
          <Text size="xs" c="dimmed" mt={2}>
            {description}
          </Text>
          {failed && !installed && !installing && error && (
            <Text size="xs" c="red" mt={4} style={{ overflowWrap: "anywhere" }}>
              {error}
            </Text>
          )}
          {installing && <Progress value={progress} size="sm" mt="xs" animated={progress === 0} />}
        </Box>
      </Group>
    </Paper>
  );
}

/**
 * Stockfish and Maia 3 with their state and one button that installs whatever is missing. Used in
 * the engine setup dialog, the Add engine dialog and the first steps of the home screen.
 */
export function RecommendedEngines({ focus }: { focus?: RecommendedEngine }) {
  const { t } = useTranslation();
  const setup = useRecommendedEngines();
  const maiaRepairInterrupted = useAtomValue(maiaRepairInterruptedAtom);
  const showMaia = setup.maiaAvailable;
  const missing = [
    !setup.hasStockfish && "stockfish",
    showMaia && (!setup.hasMaia || setup.maiaNeedsRepair) && "maia",
  ].filter(Boolean) as RecommendedEngine[];
  const extrasMissing = setup.wantsExtras && !setup.extrasInstalled;
  const showExtras = setup.wantsExtras || setup.state.extras !== "idle";

  const buttonLabel =
    missing.length === 2
      ? t("EngineSetup.InstallBoth")
      : missing[0] === "stockfish"
        ? t("EngineSetup.InstallStockfish")
        : missing[0] === "maia"
          ? setup.maiaNeedsRepair
            ? t("EngineSetup.RepairMaia")
            : t("EngineSetup.InstallMaia")
          : t("EngineSetup.InstallExtras", "Finish the Complete installation");

  const stockfishRow = (
    <EngineRow
      key="stockfish"
      icon={<IconCpu size={20} />}
      name="Stockfish"
      description={t("EngineSetup.StockfishDesc")}
      installed={setup.hasStockfish}
      installing={setup.state.stockfish === "installing"}
      failed={setup.state.stockfish === "error"}
      error={setup.errors.stockfish}
      progressId={RECOMMENDED_STOCKFISH_PROGRESS_ID}
    />
  );
  const maiaRow = showMaia && (
    <EngineRow
      key="maia"
      icon={<IconBrain size={20} />}
      name="Maia 3"
      description={t("EngineSetup.MaiaDesc")}
      installed={setup.hasMaia}
      needsRepair={setup.maiaNeedsRepair}
      installing={setup.state.maia === "installing"}
      failed={setup.state.maia === "error"}
      error={setup.errors.maia}
      progressId={MANAGED_MAIA_PROGRESS_ID}
      onCancel={() => void commands.cancelManagedMaiaInstall(MANAGED_MAIA_PROGRESS_ID)}
    />
  );

  return (
    <Stack gap="sm">
      {showMaia && setup.maiaNeedsRepair && setup.state.maia !== "installing" && (
        <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />}>
          <Text size="xs">
            {maiaRepairInterrupted
              ? t("EngineSetup.RepairMaiaInterruptedNotice")
              : t("EngineSetup.RepairMaiaNotice")}
          </Text>
        </Alert>
      )}
      {focus === "maia" ? [maiaRow, stockfishRow] : [stockfishRow, maiaRow]}
      {showMaia && showExtras && (
        <EngineRow
          key="extras"
          icon={<IconSparkles size={20} />}
          name={t("EngineSetup.Extras", "Complete installation")}
          description={t(
            "EngineSetup.ExtrasDesc",
            "More realistic human models, above all from club level. About 600 MB more.",
          )}
          installed={setup.extrasInstalled}
          installing={setup.state.extras === "installing"}
          failed={setup.state.extras === "error"}
          error={setup.errors.extras}
          progressId={managedAddonProgressId(setup.currentAddon)}
          onCancel={() =>
            void commands.cancelManagedMaiaInstall(managedAddonProgressId(setup.currentAddon))
          }
        />
      )}
      {setup.choosingPlan && !setup.installing && (
        <PlanChoice
          plan={setup.plan}
          recommended={setup.recommendedPlan}
          freeSpaceMb={setup.freeSpaceMb}
          onChange={setup.setPlan}
        />
      )}
      {missing.length > 0 || extrasMissing ? (
        <>
          <Button
            leftSection={<IconDownload size={16} />}
            loading={setup.installing}
            onClick={() => void setup.installMissing()}
          >
            {buttonLabel}
          </Button>
          <Text size="xs" c="dimmed" ta="center">
            {setup.installing
              ? t("EngineSetup.KeepUsing")
              : missing.includes("maia") && setup.wantsExtras
                ? t(
                    "EngineSetup.SpaceComplete",
                    "Needs about 2.1 GB free and an internet connection.",
                  )
                : missing.length > 0
                  ? t("EngineSetup.Space")
                  : t(
                      "EngineSetup.SpaceExtras",
                      "Needs about 600 MB free and an internet connection.",
                    )}
          </Text>
        </>
      ) : (
        <>
          <Text size="sm" c="teal" ta="center" fw={500}>
            {t("EngineSetup.AllReady")}
          </Text>
          {showMaia && setup.hasManagedMaia && !setup.extrasInstalled && !setup.wantsExtras && (
            <Text size="xs" c="dimmed" ta="center">
              {t(
                "EngineSetup.UpgradeHint",
                "You have the Basic installation. The Complete one makes bots and twins more realistic, above all from club level.",
              )}{" "}
              <Anchor size="xs" onClick={() => void setup.upgradeToComplete()}>
                {t("EngineSetup.Upgrade", "Move to Complete (about 600 MB)")}
              </Anchor>
            </Text>
          )}
        </>
      )}
      {setup.state.stockfish === "error" && !setup.hasStockfish && (
        <ManualStockfishSteps os={setup.os} />
      )}
      {!showMaia && setup.os && (
        <Text size="xs" c="dimmed">
          {t("EngineSetup.MaiaManual")}
        </Text>
      )}
    </Stack>
  );
}

/**
 * The choice between the two installations, in plain words and without model names (they are under
 * "Details"). The recommended one depends on the free space; either can be changed later in Engines.
 */
function PlanChoice({
  plan,
  recommended,
  freeSpaceMb,
  onChange,
}: {
  plan: MaiaPlan;
  recommended: MaiaPlan;
  freeSpaceMb: number | null | undefined;
  onChange: (plan: MaiaPlan) => void;
}) {
  const { t, i18n } = useTranslation();
  const [details, setDetails] = useState(false);
  const options: { value: MaiaPlan; title: string; size: string; description: string }[] = [
    {
      value: "basic",
      title: t("EngineSetup.Plan.Basic", "Basic"),
      size: t("EngineSetup.Plan.BasicSize", "About 700 MB"),
      description: t("EngineSetup.Plan.BasicDesc", "Human-like bots and preparation tools."),
    },
    {
      value: "complete",
      title: t("EngineSetup.Plan.Complete", "Complete"),
      size: t("EngineSetup.Plan.CompleteSize", "About 1.3 GB"),
      description: t(
        "EngineSetup.Plan.CompleteDesc",
        "More realistic bots and twins, above all from club level; faster preparation.",
      ),
    },
  ];
  return (
    <Stack gap={6}>
      <Radio.Group value={plan} onChange={(value) => onChange(value as MaiaPlan)}>
        <SimpleGrid cols={{ base: 1, xs: 2 }} spacing="xs">
          {options.map((option) => (
            <Radio.Card key={option.value} value={option.value} radius="md" p="sm">
              <Group wrap="nowrap" align="flex-start" gap="xs">
                <Radio.Indicator size="xs" mt={3} />
                <Box miw={0}>
                  <Group gap={6} wrap="nowrap">
                    <Text fw={600} size="sm">
                      {option.title}
                    </Text>
                    {option.value === recommended && (
                      <Badge size="xs" variant="light">
                        {t("EngineSetup.Plan.Recommended", "Recommended")}
                      </Badge>
                    )}
                  </Group>
                  <Text size="xs" c="dimmed">
                    {option.size}
                  </Text>
                  <Text size="xs" mt={4}>
                    {option.description}
                  </Text>
                </Box>
              </Group>
            </Radio.Card>
          ))}
        </SimpleGrid>
      </Radio.Group>
      <Text size="xs" c="dimmed">
        {t(
          "EngineSetup.Plan.Which",
          "Which one? The Complete one if you have plenty of free space; if not, the Basic one. You can move to the Complete one later from Engines.",
        )}
        {freeSpaceMb != null &&
          ` ${t("EngineSetup.Plan.FreeSpace", "You have {{size}} GB free.", {
            size: (freeSpaceMb / 1024).toLocaleString(i18n.language, {
              maximumFractionDigits: 1,
            }),
          })}`}{" "}
        <Anchor size="xs" onClick={() => setDetails((open) => !open)}>
          {t("EngineSetup.Plan.Details", "Details")}
        </Anchor>
      </Text>
      <Collapse in={details}>
        <Text size="xs" c="dimmed">
          {t(
            "EngineSetup.Plan.DetailsText",
            "Basic: Maia 3 (5M). Complete: also Maia 3 79M and DSC-79M (ChessDS, weights CC BY 4.0), in the same installation. Each can be added or removed later in Engines.",
          )}
        </Text>
      </Collapse>
    </Stack>
  );
}

const STOCKFISH_DOWNLOAD_PAGE = "https://stockfishchess.org/download/";

/** The Stockfish file to choose after unzipping the official download, per system. */
function stockfishFile(os: string | undefined) {
  if (os === "macos") return "stockfish/stockfish-macos-universal";
  if (os === "linux") return "stockfish/stockfish-linux-x86-64-universal";
  return "stockfish/stockfish-windows-x86-64-universal.exe";
}

/** When the automatic installation fails, how to do it by hand, right where it failed. */
function ManualStockfishSteps({ os }: { os: string | undefined }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [, setOpen] = useAtom(engineSetupOpenAtom);
  return (
    <Paper withBorder radius="md" p="sm">
      <Text size="sm" fw={600} mb={6}>
        {t("EngineSetup.Manual.Title", "Install it by hand")}
      </Text>
      <List type="ordered" size="sm" spacing={4}>
        <List.Item>
          {t("EngineSetup.Manual.Download", "Download Stockfish for your system from")}{" "}
          <Anchor size="sm" onClick={() => void openUrl(STOCKFISH_DOWNLOAD_PAGE)}>
            stockfishchess.org/download
          </Anchor>{" "}
          {t("EngineSetup.Manual.Unzip", "and unzip it.")}
        </List.Item>
        <List.Item>
          {t(
            "EngineSetup.Manual.Add",
            "Press “Add it by hand”, open the Local tab and choose the file {{file}} from the unzipped folder.",
            { file: stockfishFile(os) },
          )}
        </List.Item>
        {os === "macos" && (
          <List.Item>
            {t(
              "EngineSetup.Manual.Mac",
              "If macOS says the developer cannot be verified, open System Settings → Privacy & Security and choose “Open Anyway”.",
            )}
          </List.Item>
        )}
      </List>
      <Button
        mt="sm"
        size="xs"
        variant="light"
        leftSection={<IconPlus size={14} />}
        onClick={() => {
          setOpen(false);
          void navigate({ to: "/engines", search: { add: true } });
        }}
      >
        {t("EngineSetup.Manual.Button", "Add it by hand")}
      </Button>
    </Paper>
  );
}

/** Mounted once in the app: any "install Maia" or "install Stockfish" notice opens it in place. */
export function EngineSetupModal() {
  const { t } = useTranslation();
  const [open, setOpen] = useAtom(engineSetupOpenAtom);
  return (
    <Modal
      opened={open !== false}
      onClose={() => setOpen(false)}
      title={t("EngineSetup.Title")}
      centered
      size="lg"
    >
      <Stack gap="md">
        <Text size="sm" c="dimmed">
          {t("EngineSetup.Intro")}
        </Text>
        <RecommendedEngines focus={typeof open === "string" ? open : undefined} />
      </Stack>
    </Modal>
  );
}
