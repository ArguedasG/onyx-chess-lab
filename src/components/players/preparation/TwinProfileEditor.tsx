import {
  Alert,
  Badge,
  Button,
  Group,
  NumberInput,
  Paper,
  Progress,
  Select,
  SimpleGrid,
  Slider,
  Stack,
  Table,
  Text,
  Tooltip,
} from "@mantine/core";
import {
  IconAdjustments,
  IconPlayerStop,
  IconRefresh,
  IconScale,
  IconSparkles,
  IconTargetArrow,
} from "@tabler/icons-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { commands } from "@/bindings";
import { usePersonalityLabels } from "@/components/boards/BotPicker";
import type { BotPlayStyleId } from "@/utils/botCatalogSpecs";
import type { LocalEngine } from "@/utils/engines";
import { MAIA_ELO_MAX } from "@/utils/humanBots";
import type { ProfileGame } from "@/utils/players/profileGames";
import {
  autoModel,
  clampModelElo,
  HUMAN_MODELS,
  type HumanModel,
  humanModelName,
  isDscModel,
  modelEloRange,
  startingRating,
} from "@/utils/preparation/humanModels";
import {
  PERSONALITY_WEIGHTS,
  type ResolvedPlay,
  resolvePlay,
  type TwinEvaluation,
  type TwinOrigin,
  type TwinPlay,
  type TwinProfile,
  withEvaluation,
} from "@/utils/preparation/savedTwins";
import {
  FIT_MIN_GAMES,
  fitMinutes,
  runTwinFit,
  type TwinFitKind,
} from "@/utils/preparation/twinFit";

type Run =
  | { status: "idle" }
  | { status: "running"; kind: TwinFitKind; progress: number }
  | { status: "error"; message: string };

function signedWeight(value: number) {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${Math.abs(value).toFixed(2)}`;
}

/** The settings stored in a profile from the way it plays now. */
function playOf(resolved: ResolvedPlay): TwinPlay {
  return {
    elo: resolved.elo,
    aggression: resolved.aggression,
    simplification: resolved.simplification,
    temperature: resolved.temperature,
    model: resolved.model,
  };
}

/** Geometric mean of the probability of the move played, the twin against the comparison. */
function gainOf(evaluation: TwinEvaluation) {
  return (Math.exp(evaluation.twin.logLikelihood - evaluation.maia.logLikelihood) - 1) * 100;
}

export function OriginBadge({ origin }: { origin: TwinOrigin }) {
  const { t } = useTranslation();
  const labels: Record<TwinOrigin, { label: string; color: string; hint: string }> = {
    default: {
      label: t("Preparation.Twin.Origin.Automatic", "Automatic"),
      color: "gray",
      hint: t(
        "Preparation.Twin.Origin.AutomaticHint",
        "Out of the book it plays with the human model of the player's level among the installed ones, at that model's rating for them, without a style of its own.",
      ),
    },
    measured: {
      label: t("Preparation.Twin.Origin.Measured", "Measured style"),
      color: "grape",
      hint: t(
        "Preparation.Twin.Origin.MeasuredHint",
        "Style weights fitted on the player's older games that predict the recent ones better than Maia.",
      ),
    },
    fitted: {
      label: t("Preparation.Twin.Origin.Fitted", "Autotuned"),
      color: "teal",
      hint: t(
        "Preparation.Twin.Origin.FittedHintV2",
        "Rating and variability fitted on the player's older games; they predict the recent ones better than the automatic settings.",
      ),
    },
    manual: {
      label: t("Preparation.Twin.Origin.Manual", "Adjusted by hand, not measured"),
      color: "orange",
      hint: t(
        "Preparation.Twin.Origin.ManualHintV2",
        "Changed by hand: nothing says it resembles the player more. «Evaluate» compares it with the automatic settings on their games.",
      ),
    },
  };
  const entry = labels[origin];
  return (
    <Tooltip label={entry.hint} multiline maw={320}>
      <Badge variant="light" color={entry.color} style={{ textTransform: "none" }}>
        {entry.label}
      </Badge>
    </Tooltip>
  );
}

/**
 * One profile of a twin (a rhythm or every game): how it plays out of the book, edited by hand
 * or measured on the player's games, and the evaluations that say whether it resembles the player
 * more than its automatic settings (the model of their level at its rating for them).
 */
export default function TwinProfileEditor({
  profile,
  games,
  name,
  engines,
  onChange,
}: {
  profile: TwinProfile;
  /** The player's games of this profile. */
  games: ProfileGame[];
  name: string;
  /** The installed engine of each human model. */
  engines: Map<HumanModel, LocalEngine>;
  onChange: (profile: TwinProfile) => void;
}) {
  const { t } = useTranslation();
  const personalities = usePersonalityLabels().play;
  const [run, setRun] = useState<Run>({ status: "idle" });
  const runId = useRef<string | null>(null);
  useEffect(
    () => () => {
      if (runId.current) void commands.cancelAnalysis(runId.current);
    },
    [],
  );
  // The editor follows the profile shown; a run of another one is cancelled.
  useEffect(() => {
    setRun({ status: "idle" });
    return () => {
      if (runId.current) void commands.cancelAnalysis(runId.current);
    };
  }, [profile.key]);

  const installed = new Set(engines.keys());
  const play = resolvePlay(profile, installed);
  const engine = engines.get(play.model) ?? null;
  const playerRating = profile.rating ?? play.elo;
  // The model Onyx would pick now: a fitted profile tuned with another one can be retuned.
  const suggested = autoModel(installed, profile.platform, playerRating);
  const retune =
    !play.automatic && profile.origin !== "manual" && suggested !== play.model ? suggested : null;
  const range = modelEloRange(play.model);
  const setPlay = (change: Partial<TwinPlay>) =>
    onChange({ ...profile, play: { ...playOf(play), ...change }, origin: "manual" });

  /** A model chosen by hand starts at its rating for the player; "auto" goes back to the default. */
  function chooseModel(value: HumanModel | "auto") {
    if (value === "auto") {
      onChange({ ...profile, origin: "default" });
      return;
    }
    setPlay({
      model: value,
      elo: startingRating(value, profile.platform, playerRating),
      temperature: 1,
      ...(isDscModel(value) ? { aggression: 0, simplification: 0 } : {}),
    });
  }

  async function measure(kind: TwinFitKind, model: HumanModel = play.model) {
    // Retuning with another model starts from that model's default for the player.
    const current: ResolvedPlay =
      model === play.model
        ? play
        : {
            elo: startingRating(model, profile.platform, playerRating),
            aggression: 0,
            simplification: 0,
            temperature: 1,
            model,
            automatic: false,
            fallback: false,
          };
    const runEngine = engines.get(model);
    if (!runEngine) return;
    const id = `twin-fit-${profile.key}-${Date.now()}`;
    runId.current = id;
    setRun({ status: "running", kind, progress: 0 });
    try {
      const evaluation = await runTwinFit({
        id,
        kind,
        games,
        profile,
        play: current,
        engine: runEngine,
        onProgress: (progress) => setRun({ status: "running", kind, progress }),
      });
      if (evaluation) {
        const next = withEvaluation(profile, evaluation);
        // A fitted way of playing is used only if it predicts the recent games better; a retune
        // with the model of the player's level is adopted anyway, since that model predicts them
        // better at any of its ratings (twin bench, I-67).
        const adopt = kind !== "fixed" && (evaluation.improves || model !== play.model);
        onChange(
          adopt
            ? {
                ...next,
                play: evaluation.play,
                origin: kind === "autotune" ? "fitted" : "measured",
              }
            : next,
        );
      }
      setRun({ status: "idle" });
    } catch (error) {
      setRun({ status: "error", message: error instanceof Error ? error.message : String(error) });
    } finally {
      runId.current = null;
    }
  }

  const latest = profile.evaluations[0];
  const enough = games.length >= FIT_MIN_GAMES;
  const minutes = (kind: TwinFitKind) => fitMinutes(kind, profile, play);
  const modelOptions = [
    {
      value: "auto",
      label: t("Preparation.Twin.ModelAuto", "Automatic ({{model}})", {
        model: humanModelName(suggested),
      }),
    },
    ...HUMAN_MODELS.filter((model) => installed.has(model)).map((model) => ({
      value: model,
      label: humanModelName(model),
    })),
  ];

  return (
    <Stack gap="md">
      <Paper withBorder radius="md" p="md">
        <Stack gap="sm">
          <Group justify="space-between" wrap="wrap" gap="xs">
            <Group gap="xs">
              <IconAdjustments size={16} />
              <Text fw={700}>{t("Preparation.Twin.OutOfBook", "Out of the book")}</Text>
              <OriginBadge origin={profile.origin} />
            </Group>
            <Button
              size="xs"
              variant="subtle"
              color="gray"
              leftSection={<IconRefresh size={14} />}
              disabled={profile.origin === "default"}
              onClick={() => onChange({ ...profile, origin: "default" })}
            >
              {t("Preparation.Twin.ResetAutomatic", "Back to automatic")}
            </Button>
          </Group>
          {play.fallback && (
            <Alert color="yellow" variant="light">
              <Text size="xs">
                {t(
                  "Preparation.Twin.ModelMissing",
                  "It was set up with {{model}}, which is not installed: it plays with Maia 3 5M at the player's level until you install it again (Engines → Maia → Optional improvements).",
                  { model: humanModelName(profile.play.model ?? "maia3") },
                )}
              </Text>
            </Alert>
          )}
          {retune && run.status !== "running" && (
            <Alert color="teal" variant="light">
              <Group justify="space-between" wrap="wrap" gap="xs">
                <Text size="xs" style={{ flex: 1, minWidth: 220 }}>
                  {t(
                    "Preparation.Twin.RetuneHint",
                    "Tuned with {{old}}. With {{new}} it would resemble {{name}} more.",
                    {
                      old: humanModelName(play.model),
                      new: humanModelName(retune),
                      name,
                    },
                  )}
                </Text>
                <Button
                  size="compact-xs"
                  color="teal"
                  leftSection={<IconSparkles size={12} />}
                  disabled={!enough}
                  onClick={() => void measure("autotune", retune)}
                >
                  {t("Preparation.Twin.Retune", "Retune with {{model}}", {
                    model: humanModelName(retune),
                  })}
                </Button>
              </Group>
            </Alert>
          )}
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="lg" verticalSpacing="sm">
            <Select
              label={t("Preparation.Twin.Model", "Human model")}
              description={t(
                "Preparation.Twin.ModelHint",
                "Automatic picks the most faithful installed model for the player's level.",
              )}
              data={modelOptions}
              value={play.automatic ? "auto" : play.model}
              allowDeselect={false}
              onChange={(value) => value && chooseModel(value as HumanModel | "auto")}
            />
            <NumberInput
              label={t("Preparation.Twin.Elo", "Rating out of the book")}
              description={
                profile.rating
                  ? t(
                      "Preparation.Twin.LatestRatingModel",
                      "Latest rating at this rhythm: {{rating}}. The model's scale is not the platform's: {{model}} starts at {{start}} for them.",
                      {
                        rating: profile.rating,
                        model: humanModelName(play.model),
                        start: startingRating(play.model, profile.platform, profile.rating),
                      },
                    )
                  : t("Preparation.Twin.NoRating", "These games have no rating")
              }
              min={range.min}
              max={range.max}
              step={50}
              value={play.elo}
              onChange={(value) =>
                typeof value === "number" && setPlay({ elo: clampModelElo(play.model, value) })
              }
            />
            <Stack gap={4}>
              <Text size="sm" fw={500}>
                {t("Preparation.Twin.Variability", "Variability")}
              </Text>
              <Text size="xs" c="dimmed">
                {t(
                  "Preparation.Twin.VariabilityHint",
                  "Below 1 it repeats its most likely moves more; above 1 it spreads its choices, and its mistakes, more.",
                )}
              </Text>
              <Slider
                min={0.5}
                max={1.5}
                step={0.05}
                value={play.temperature}
                label={(value) => value.toFixed(2)}
                marks={[{ value: 0.5 }, { value: 1, label: "1" }, { value: 1.5 }]}
                onChange={(value) => setPlay({ temperature: value })}
              />
            </Stack>
            {!isDscModel(play.model) &&
              (
                [
                  [
                    "aggression",
                    t("Preparation.Twin.Aggression", "Aggression"),
                    t("Preparation.Twin.Defensive", "Defensive"),
                    t("Preparation.Twin.Aggressive", "Aggressive"),
                  ],
                  [
                    "simplification",
                    t("Preparation.Twin.Simplification", "Simplification"),
                    t("Preparation.Twin.Complicates", "Keeps tension"),
                    t("Preparation.Twin.Simplifies", "Simplifies"),
                  ],
                ] as const
              ).map(([axis, label, low, high]) => (
                <Stack key={axis} gap={4}>
                  <Group justify="space-between">
                    <Text size="sm" fw={500}>
                      {label}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {signedWeight(play[axis])}
                    </Text>
                  </Group>
                  <Slider
                    min={-1}
                    max={1}
                    step={0.05}
                    value={play[axis]}
                    label={(value) => signedWeight(value)}
                    marks={[{ value: -1 }, { value: 0 }, { value: 1 }]}
                    onChange={(value) => setPlay({ [axis]: value })}
                  />
                  {/* Under the slider, not as marks: a mark's label is centred on the end and
                    spills out of the slider into the next column. */}
                  <Group justify="space-between" wrap="nowrap" gap="xs" mt={4}>
                    <Text size="xs" c="dimmed">
                      {low}
                    </Text>
                    <Text size="xs" c="dimmed" ta="right">
                      {high}
                    </Text>
                  </Group>
                </Stack>
              ))}
          </SimpleGrid>
          {isDscModel(play.model) ? (
            <Text size="xs" c="dimmed">
              {t(
                "Preparation.Twin.NoStyleDsc",
                "With DSC the twin has no style weights: DSC already learned how players of each level choose.",
              )}
            </Text>
          ) : (
            <Group gap={6} wrap="wrap">
              <Text size="xs" c="dimmed">
                {t("Preparation.Twin.StartFrom", "Start from a personality:")}
              </Text>
              {(Object.keys(PERSONALITY_WEIGHTS) as BotPlayStyleId[]).map((id) => (
                <Tooltip key={id} label={personalities[id].description} multiline maw={260}>
                  <Button
                    size="compact-xs"
                    variant="default"
                    onClick={() => setPlay({ ...PERSONALITY_WEIGHTS[id] })}
                  >
                    {personalities[id].name}
                  </Button>
                </Tooltip>
              ))}
            </Group>
          )}
          {!isDscModel(play.model) && play.elo > MAIA_ELO_MAX && (
            <Text size="xs" c="dimmed">
              {t(
                "Preparation.Twin.AboveMaia",
                "Above {{max}} Maia plays at {{max}} and Stockfish checks its moves, as with the strongest catalogue bots; the rating is not fitted there.",
                { max: MAIA_ELO_MAX },
              )}
            </Text>
          )}
        </Stack>
      </Paper>

      <Paper withBorder radius="md" p="md">
        <Stack gap="sm">
          <Group gap="xs">
            <IconScale size={16} />
            <Text fw={700}>{t("Preparation.Twin.Measure", "Measure against their games")}</Text>
          </Group>
          <Text size="xs" c="dimmed">
            {t(
              "Preparation.Twin.MeasureHintV2",
              "In {{name}}'s moves after the opening, how likely the twin is to play the real move compared with {{model}} at its rating for them. Measuring and autotuning fit on the older games and check on the most recent ones, which are left out; their result is used only if it predicts those games better. Evaluating checks the current settings, as they are, on every game.",
              { name, model: humanModelName(play.model) },
            )}
          </Text>
          {!enough && (
            <Text size="xs" c="dimmed">
              {t("Preparation.Twin.ProfileFewGames", "It needs at least {{count}} games.", {
                count: FIT_MIN_GAMES,
              })}
            </Text>
          )}
          {run.status === "running" ? (
            <Group gap="sm" wrap="nowrap">
              <Progress value={run.progress} animated striped style={{ flex: 1 }} />
              <Button
                size="xs"
                variant="default"
                leftSection={<IconPlayerStop size={14} />}
                onClick={() => runId.current && void commands.cancelAnalysis(runId.current)}
              >
                {t("Preparation.Twin.Stop", "Stop")}
              </Button>
            </Group>
          ) : (
            <Group gap="xs" wrap="wrap">
              <Tooltip
                label={t(
                  "Preparation.Twin.MeasureStyleHint",
                  "The two style weights at the current rating. About {{time}}.",
                  { time: minutes("style") },
                )}
              >
                <Button
                  size="xs"
                  variant="light"
                  leftSection={<IconScale size={14} />}
                  disabled={!engine || !enough}
                  onClick={() => void measure("style")}
                >
                  {t("Preparation.Twin.MeasureStyle", "Measure the style")}
                </Button>
              </Tooltip>
              <Tooltip
                label={t(
                  "Preparation.Twin.AutotuneHintV2",
                  "{{model}}'s rating around the player's converted one, and the variability. About {{time}}.",
                  { model: humanModelName(play.model), time: minutes("autotune") },
                )}
              >
                <Button
                  size="xs"
                  variant="light"
                  color="teal"
                  leftSection={<IconSparkles size={14} />}
                  disabled={!engine || !enough}
                  onClick={() => void measure("autotune")}
                >
                  {t("Preparation.Twin.Autotune", "Autotune")}
                </Button>
              </Tooltip>
              <Tooltip
                label={t(
                  "Preparation.Twin.EvaluateHintV2",
                  "The current settings against the automatic ones, on every game: first choice, first three and game by game. About {{time}}.",
                  { time: minutes("fixed") },
                )}
              >
                <Button
                  size="xs"
                  variant="default"
                  leftSection={<IconTargetArrow size={14} />}
                  disabled={!engine || !enough}
                  onClick={() => void measure("fixed")}
                >
                  {t("Preparation.Twin.Evaluate", "Evaluate these settings")}
                </Button>
              </Tooltip>
            </Group>
          )}
          {run.status === "error" && <Alert color="red">{run.message}</Alert>}
          {latest && <EvaluationView evaluation={latest} name={name} />}
          {profile.evaluations.length > 1 && (
            <EvaluationHistory evaluations={profile.evaluations.slice(1)} />
          )}
        </Stack>
      </Paper>
    </Stack>
  );
}

function useKindLabel() {
  const { t } = useTranslation();
  return (kind: TwinFitKind) =>
    kind === "style"
      ? t("Preparation.Twin.Kind.Style", "Style")
      : kind === "autotune"
        ? t("Preparation.Twin.Kind.Autotune", "Autotune")
        : t("Preparation.Twin.Kind.Fixed", "Evaluation");
}

function axisVerdict(
  deviation: { delta: number; stdError: number },
  labels: { more: string; less: string; same: string },
) {
  // Two standard errors: a clear difference with this sample.
  if (Math.abs(deviation.delta) < 2 * deviation.stdError) return labels.same;
  return deviation.delta > 0 ? labels.more : labels.less;
}

function EvaluationView({ evaluation, name }: { evaluation: TwinEvaluation; name: string }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  const gain = gainOf(evaluation);
  const fitted = evaluation.kind !== "fixed";
  // Evaluations from twins v2 name their model and compare with its automatic settings.
  const v2 = evaluation.play.model !== undefined;
  const model = humanModelName(evaluation.play.model ?? "maia3");
  const top3 = evaluation.twin.top3 !== undefined && evaluation.maia.top3 !== undefined;
  const percent = (value: number | undefined) => `${((value ?? 0) * 100).toFixed(0)}%`;
  return (
    <Stack gap="xs">
      <Group gap="xs" wrap="wrap">
        <Badge variant="outline" color="gray" style={{ textTransform: "none" }}>
          {`${kindLabel(evaluation.kind)} · ${evaluation.at.slice(0, 10)}`}
        </Badge>
        <Badge
          variant="light"
          color={evaluation.improves ? "teal" : "gray"}
          style={{ textTransform: "none" }}
        >
          {v2
            ? evaluation.improves
              ? t(
                  "Preparation.Twin.ImprovesAuto",
                  "Resembles {{name}} more than the automatic settings",
                  { name },
                )
              : fitted
                ? t(
                    "Preparation.Twin.AutoWins",
                    "The automatic settings predict as well or better: not used",
                  )
                : t("Preparation.Twin.NoBetterAuto", "No better than the automatic settings")
            : evaluation.improves
              ? t("Preparation.Twin.Improves", "Resembles {{name}} more than Maia", { name })
              : fitted
                ? t("Preparation.Twin.MaiaWins", "Maia alone predicts as well or better: not used")
                : t("Preparation.Twin.NoBetter", "No better than Maia alone")}
        </Badge>
      </Group>
      <SimpleGrid cols={{ base: 1, sm: 2 }}>
        <Table withTableBorder verticalSpacing={4}>
          <Table.Thead>
            <Table.Tr>
              <Table.Th />
              <Table.Th ta="right">{t("Preparation.Twin.Top", "First choice")}</Table.Th>
              {top3 && <Table.Th ta="right">{t("Preparation.Twin.Top3", "First three")}</Table.Th>}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            <Table.Tr>
              <Table.Td fw={600}>
                {fitted
                  ? t("Preparation.Twin.ResultRow", "Result")
                  : t("Preparation.Twin.TwinRow", "Twin")}
              </Table.Td>
              <Table.Td ta="right">{percent(evaluation.twin.top)}</Table.Td>
              {top3 && <Table.Td ta="right">{percent(evaluation.twin.top3)}</Table.Td>}
            </Table.Tr>
            <Table.Tr>
              <Table.Td>
                {v2
                  ? t("Preparation.Twin.AutoRow", "Automatic ({{model}} {{elo}})", {
                      model,
                      elo: evaluation.maiaElo,
                    })
                  : t("Preparation.Twin.MaiaRow", "Maia {{elo}}", { elo: evaluation.maiaElo })}
              </Table.Td>
              <Table.Td ta="right">{percent(evaluation.maia.top)}</Table.Td>
              {top3 && <Table.Td ta="right">{percent(evaluation.maia.top3)}</Table.Td>}
            </Table.Tr>
          </Table.Tbody>
        </Table>
        <Stack gap={4}>
          <Text size="sm">
            {v2
              ? gain >= 0
                ? t(
                    "Preparation.Twin.GainAuto",
                    "The real move is on average {{gain}}% more likely than with the automatic settings.",
                    { gain: gain.toFixed(1) },
                  )
                : t(
                    "Preparation.Twin.LossAuto",
                    "The real move is on average {{gain}}% less likely than with the automatic settings.",
                    { gain: Math.abs(gain).toFixed(1) },
                  )
              : gain >= 0
                ? t(
                    "Preparation.Twin.Gain",
                    "The real move is on average {{gain}}% more likely than with Maia alone.",
                    { gain: gain.toFixed(1) },
                  )
                : t(
                    "Preparation.Twin.Loss",
                    "The real move is on average {{gain}}% less likely than with Maia alone.",
                    { gain: Math.abs(gain).toFixed(1) },
                  )}
          </Text>
          {fitted && v2 && evaluation.kind === "autotune" && (
            <Text size="xs">
              {t(
                "Preparation.Twin.FittedModel",
                "Fitted: {{model}} at {{elo}}, variability {{temperature}}.",
                {
                  model,
                  elo: evaluation.play.elo,
                  temperature: evaluation.play.temperature.toFixed(2),
                },
              )}
            </Text>
          )}
          {fitted && !(v2 && evaluation.kind === "autotune") && (
            <Text size="xs">
              {t(
                "Preparation.Twin.FittedPlay",
                "Fitted: rating {{elo}}, aggression {{aggression}}, simplification {{simplification}}, variability {{temperature}}.",
                {
                  elo: evaluation.play.elo,
                  aggression: signedWeight(evaluation.play.aggression),
                  simplification: signedWeight(evaluation.play.simplification),
                  temperature: evaluation.play.temperature.toFixed(2),
                },
              )}
            </Text>
          )}
          <Text size="xs" c="dimmed">
            {fitted
              ? t(
                  "Preparation.Twin.FitSample",
                  "Checked on {{positions}} positions of the most recent games, left out of the fit.",
                  { positions: evaluation.positions },
                )
              : t("Preparation.Twin.FixedSample", "Checked on {{positions}} positions.", {
                  positions: evaluation.positions,
                })}
          </Text>
        </Stack>
      </SimpleGrid>
      {evaluation.aggression && evaluation.simplification && (
        <Group gap="xs" wrap="wrap">
          {(
            [
              [
                t("Preparation.Twin.Aggression", "Aggression"),
                axisVerdict(evaluation.aggression, {
                  more: t("Preparation.Twin.MoreAggressive", "more aggressive than expected"),
                  less: t("Preparation.Twin.LessAggressive", "more defensive than expected"),
                  same: t("Preparation.Twin.AsExpected", "as expected"),
                }),
                evaluation.aggression,
              ],
              [
                t("Preparation.Twin.Simplification", "Simplification"),
                axisVerdict(evaluation.simplification, {
                  more: t("Preparation.Twin.MoreSimplifying", "simplifies more than expected"),
                  less: t("Preparation.Twin.MoreComplicating", "keeps more tension than expected"),
                  same: t("Preparation.Twin.AsExpected", "as expected"),
                }),
                evaluation.simplification,
              ],
            ] as const
          ).map(([label, verdict, deviation]) => (
            <Tooltip
              key={label}
              label={`${signedWeight(deviation.delta)} ± ${deviation.stdError.toFixed(2)}`}
            >
              <Badge
                variant="light"
                color={Math.abs(deviation.delta) < 2 * deviation.stdError ? "gray" : "grape"}
                style={{ textTransform: "none" }}
              >
                {`${label}: ${verdict}`}
              </Badge>
            </Tooltip>
          ))}
        </Group>
      )}
      {evaluation.eloFits.length > 1 && (
        <Text size="xs" c="dimmed">
          {v2
            ? t("Preparation.Twin.EloFitsModel", "{{model}}, first choice by rating: {{list}}.", {
                model,
                list: eloFitList(evaluation),
              })
            : t("Preparation.Twin.EloFits", "Maia alone, first choice by rating: {{list}}.", {
                list: eloFitList(evaluation),
              })}
        </Text>
      )}
      {evaluation.strips && evaluation.strips.length > 0 && (
        <GameStrips strips={evaluation.strips} />
      )}
    </Stack>
  );
}

function eloFitList(evaluation: TwinEvaluation) {
  return [...evaluation.eloFits]
    .sort((a, b) => a.elo - b.elo)
    .map((entry) => `${entry.elo} ${(entry.fit.top * 100).toFixed(0)}%`)
    .join(" · ");
}

const STRIP_COLORS: Record<string, string> = {
  "1": "var(--mantine-color-teal-6)",
  "2": "var(--mantine-color-yellow-5)",
  "3": "var(--mantine-color-orange-5)",
  x: "var(--mantine-color-gray-5)",
};

/** Game by game, the rank the twin gave each real move: first, second, third or lower. */
function GameStrips({ strips }: { strips: NonNullable<TwinEvaluation["strips"]> }) {
  const { t } = useTranslation();
  const legend: [string, string][] = [
    ["1", t("Preparation.Twin.Strip.First", "first choice")],
    ["2", t("Preparation.Twin.Strip.Second", "second")],
    ["3", t("Preparation.Twin.Strip.Third", "third")],
    ["x", t("Preparation.Twin.Strip.Other", "lower")],
  ];
  return (
    <Stack gap={4}>
      <Text size="xs" fw={600} c="dimmed">
        {t("Preparation.Twin.Strip.Title", "Game by game: where the real move was")}
      </Text>
      {strips.map((strip, index) => (
        <Group key={`${strip.day ?? ""}-${index}`} gap={6} wrap="nowrap">
          <Text size="xs" c="dimmed" w={80} style={{ flexShrink: 0 }}>
            {strip.day ?? "—"}
          </Text>
          <Group gap={2} wrap="nowrap">
            {[...strip.ranks].map((rank, move) => (
              <div
                key={move}
                style={{
                  width: 10,
                  height: 10,
                  borderRadius: 2,
                  background: STRIP_COLORS[rank] ?? STRIP_COLORS.x,
                }}
              />
            ))}
          </Group>
        </Group>
      ))}
      <Group gap="sm" wrap="wrap">
        {legend.map(([rank, label]) => (
          <Group key={rank} gap={4} wrap="nowrap">
            <div
              style={{ width: 10, height: 10, borderRadius: 2, background: STRIP_COLORS[rank] }}
            />
            <Text size="xs" c="dimmed">
              {label}
            </Text>
          </Group>
        ))}
      </Group>
    </Stack>
  );
}

function EvaluationHistory({ evaluations }: { evaluations: TwinEvaluation[] }) {
  const { t } = useTranslation();
  const kindLabel = useKindLabel();
  return (
    <Stack gap={4}>
      <Text size="xs" fw={600} c="dimmed">
        {t("Preparation.Twin.History", "Earlier measurements")}
      </Text>
      {evaluations.map((evaluation) => {
        const gain = gainOf(evaluation);
        return (
          <Text key={evaluation.at} size="xs" c="dimmed">
            {`${evaluation.at.slice(0, 10)} · ${kindLabel(evaluation.kind)} · ${evaluation.play.model ? `${humanModelName(evaluation.play.model)} ` : ""}${evaluation.play.elo} · ${
              gain >= 0 ? "+" : "−"
            }${Math.abs(gain).toFixed(1)}% · ${(evaluation.twin.top * 100).toFixed(0)}% / ${(
              evaluation.maia.top * 100
            ).toFixed(0)}%`}
          </Text>
        );
      })}
    </Stack>
  );
}
