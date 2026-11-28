import { Alert, Button, Group, Loader, Stack, Text } from "@mantine/core";
import { Modal } from "@/components/common/Modal";
import { IconAlertTriangle, IconEye } from "@tabler/icons-react";
import { useAtomValue } from "jotai";
import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation as useTrainingTranslation } from "react-i18next";
import { enginesAtom } from "@/state/atoms";
import { getBestMovesOnce, type LocalEngine } from "@/utils/engines";
import { isMaiaEngine } from "@/utils/humanBots";
import {
  describeTacticsSolution,
  getPreparedSolutionLine,
  type TacticsSolutionLine,
} from "@/utils/tacticsSolution";
import type { TacticsLoadedExercise } from "@/utils/tacticsTraining";

type Props = {
  opened: boolean;
  exercise: TacticsLoadedExercise;
  onClose: () => void;
  /** The solution was confirmed and resolved; the page shows it on its own board. */
  onReveal: (solution: TacticsSolutionLine) => void;
};

export default function TacticsSolutionModal({ opened, exercise, onClose, onReveal }: Props) {
  const { t } = useTrainingTranslation();
  const storedEngines = useAtomValue(enginesAtom);
  const engines = useMemo(() => storedEngines ?? [], [storedEngines]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const revealRecorded = useRef(false);

  useEffect(() => {
    if (!opened) return;
    setLoading(false);
    setError("");
    revealRecorded.current = false;
  }, [exercise.id, opened]);

  async function revealSolution() {
    if (loading || revealRecorded.current) return;
    setLoading(true);
    setError("");
    try {
      const prepared = getPreparedSolutionLine(exercise.solutionLines);
      let resolved: TacticsSolutionLine;
      if (prepared) {
        resolved = describeTacticsSolution(exercise.fen, prepared);
      } else {
        const localEngines = engines.filter(
          (engine): engine is LocalEngine =>
            engine.type === "local" && Boolean(engine.path) && !isMaiaEngine(engine),
        );
        const engine =
          localEngines.find((candidate) => /stockfish/i.test(candidate.name)) ?? localEngines[0];
        if (!engine) {
          throw new Error(
            t(
              "Training.Tactics.Solution.EngineMissing",
              "Set up Stockfish or another objective local engine to calculate this solution.",
            ),
          );
        }
        const bestMoves = await getBestMovesOnce(
          engine,
          { t: "Depth", c: 18 },
          { fen: exercise.fen, moves: [], extraOptions: [{ name: "MultiPV", value: "1" }] },
        );
        const best = bestMoves[0];
        if (!best?.uciMoves.length) {
          throw new Error(
            t(
              "Training.Tactics.Solution.EngineEmpty",
              "The engine did not return a solution for this position.",
            ),
          );
        }
        resolved = describeTacticsSolution(exercise.fen, best.uciMoves, best.sanMoves);
      }

      if (!revealRecorded.current) {
        revealRecorded.current = true;
        onReveal(resolved);
      }
    } catch (reason) {
      setError(
        reason instanceof Error
          ? reason.message
          : t("Training.Tactics.Solution.Error", "The solution could not be displayed."),
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <Modal
      opened={opened}
      onClose={() => !loading && onClose()}
      closeOnClickOutside={!loading}
      closeOnEscape={!loading}
      withCloseButton={!loading}
      title={t("Training.Tactics.Solution.Title", "View solution")}
      size="sm"
    >
      {loading ? (
        <Stack align="center" py="lg">
          <Loader />
          <Text c="dimmed" ta="center">
            {getPreparedSolutionLine(exercise.solutionLines)
              ? t("Training.Tactics.Solution.Preparing", "Preparing the solution…")
              : t("Training.Tactics.Solution.Calculating", "Calculating the solution locally…")}
          </Text>
        </Stack>
      ) : (
        <Stack>
          <Alert color="orange" icon={<IconAlertTriangle size={18} />}>
            {t(
              "Training.Tactics.Solution.Confirm",
              "Are you sure? Viewing the solution will count as a failed attempt, and you will still need to reproduce the line correctly.",
            )}
          </Alert>
          {error && <Alert color="red">{error}</Alert>}
          <Group justify="flex-end">
            <Button variant="default" onClick={onClose}>
              {t("Common.Cancel", "Cancel")}
            </Button>
            <Button color="orange" leftSection={<IconEye size={16} />} onClick={revealSolution}>
              {error
                ? t("Training.Tactics.Solution.TryAgain", "Try again")
                : t("Training.Tactics.Solution.ConfirmAction", "View anyway")}
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}
