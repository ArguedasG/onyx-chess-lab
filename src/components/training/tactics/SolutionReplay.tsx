import { useTranslation as useTrainingTranslation } from "react-i18next";
import {
  ActionIcon,
  Button,
  Group,
  Paper,
  Stack,
  Text,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import {
  IconChevronLeft,
  IconChevronRight,
  IconPlayerPauseFilled,
  IconPlayerPlayFilled,
  IconPlayerSkipBack,
  IconTargetArrow,
} from "@tabler/icons-react";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import Board from "@/components/boards/Board";
import { TreeStateContext, TreeStateProvider } from "@/components/common/TreeStateContext";
import { playSound } from "@/utils/sound";
import { buildSolutionTree, type TacticsSolutionLine } from "@/utils/tacticsSolution";

/** Pause between the moves of the automatic replay, and before its first move. */
export const SOLUTION_REPLAY_STEP_MS = 900;

/**
 * Replay state of a shown solution: the number of moves on the board and whether it advances on
 * its own. It starts playing from the exercise position.
 */
export function useSolutionReplay(solution: TacticsSolutionLine | null) {
  const length = solution?.uciMoves.length ?? 0;
  const [ply, setPly] = useState(0);
  const [playing, setPlaying] = useState(false);

  useEffect(() => {
    setPly(0);
    setPlaying(solution !== null);
  }, [solution]);

  useEffect(() => {
    if (!playing) return;
    if (ply >= length) {
      setPlaying(false);
      return;
    }
    const timer = setTimeout(
      () => setPly((value) => Math.min(length, value + 1)),
      SOLUTION_REPLAY_STEP_MS,
    );
    return () => clearTimeout(timer);
  }, [length, playing, ply]);

  return {
    ply,
    playing,
    goTo(target: number) {
      setPlaying(false);
      setPly(Math.max(0, Math.min(length, target)));
    },
    togglePlay() {
      if (playing) {
        setPlaying(false);
        return;
      }
      // Playing again from the end replays the line from the start.
      if (ply >= length) setPly(0);
      setPlaying(true);
    },
  };
}

export type SolutionReplayState = ReturnType<typeof useSolutionReplay>;

/** The solution played on the session's own board, read-only, at the given move. */
export function SolutionReplayBoard({
  fen,
  line,
  orientation,
  ply,
}: {
  fen: string;
  line: string[];
  orientation: "white" | "black";
  ply: number;
}) {
  const initial = useMemo(
    () => buildSolutionTree(fen, line, orientation),
    [fen, line, orientation],
  );
  return (
    <TreeStateProvider initial={initial}>
      <SolutionReplayBoardInner ply={ply} />
    </TreeStateProvider>
  );
}

function SolutionReplayBoardInner({ ply }: { ply: number }) {
  const store = useContext(TreeStateContext)!;
  const goToMove = useStore(store, (state) => state.goToMove);
  const boardRef = useRef<HTMLDivElement>(null);
  const shownPly = useRef(0);

  useEffect(() => {
    let node = store.getState().root;
    const path: number[] = [];
    while (path.length < ply && node.children[0]) {
      node = node.children[0];
      path.push(0);
    }
    // Only a single step forward sounds like a move; jumps and steps back stay silent.
    if (path.length === shownPly.current + 1 && node.san) {
      playSound(node.san.includes("x"), node.san.includes("+"));
    }
    shownPly.current = path.length;
    goToMove(path);
  }, [goToMove, ply, store]);

  return <Board editingMode={false} movable="none" viewOnly boardRef={boardRef} />;
}

/** Side panel of a shown solution: the line with the current move, replay controls and the way out. */
export function SolutionReplayPanel({
  fen,
  solution,
  replay,
  onPractice,
}: {
  fen: string;
  solution: TacticsSolutionLine;
  replay: SolutionReplayState;
  onPractice: () => void;
}) {
  const { t } = useTrainingTranslation();
  const length = solution.sanMoves.length;
  const firstHalfMove = fen.split(" ")[1] === "b" ? 1 : 0;
  const fullMove = Number(fen.split(" ")[5]) || 1;

  return (
    <Paper withBorder p="sm">
      <Stack gap="sm">
        <Group justify="space-between" wrap="nowrap">
          <Text fw={600} size="sm">
            {t("Training.Tactics.Solution.PrincipalLine", "Principal solution")}
          </Text>
          <Text size="xs" c="dimmed">
            {replay.ply}/{length}
          </Text>
        </Group>
        <Text size="sm" style={{ lineHeight: 1.9 }}>
          {solution.sanMoves.map((san, index) => {
            const halfMove = firstHalfMove + index;
            const number = fullMove + Math.floor(halfMove / 2);
            const prefix = halfMove % 2 === 0 ? `${number}. ` : index === 0 ? `${number}… ` : "";
            const current = replay.ply === index + 1;
            return (
              <span key={index}>
                {prefix && (
                  <Text span c="dimmed" size="sm">
                    {prefix}
                  </Text>
                )}
                <UnstyledButton
                  onClick={() => replay.goTo(index + 1)}
                  px={4}
                  style={{
                    borderRadius: 4,
                    fontWeight: current ? 700 : 500,
                    background: current ? "var(--mantine-primary-color-light)" : undefined,
                    color: current ? "var(--mantine-primary-color-light-color)" : undefined,
                    opacity: replay.ply >= index + 1 ? 1 : 0.55,
                  }}
                >
                  {san}
                </UnstyledButton>{" "}
              </span>
            );
          })}
        </Text>
        <Group justify="center" gap={6}>
          <Tooltip label={t("Training.Tactics.Solution.Restart", "Back to the start")}>
            <ActionIcon
              variant="default"
              size="lg"
              onClick={() => replay.goTo(0)}
              disabled={replay.ply === 0}
              aria-label={t("Training.Tactics.Solution.Restart", "Back to the start")}
            >
              <IconPlayerSkipBack size={16} />
            </ActionIcon>
          </Tooltip>
          <ActionIcon
            variant="default"
            size="lg"
            onClick={() => replay.goTo(replay.ply - 1)}
            disabled={replay.ply === 0}
            aria-label={t("Training.Tactics.Solution.Previous", "Previous move")}
          >
            <IconChevronLeft size={18} />
          </ActionIcon>
          <ActionIcon
            variant="filled"
            size="lg"
            onClick={replay.togglePlay}
            aria-label={
              replay.playing
                ? t("Training.Tactics.Solution.Pause", "Pause")
                : t("Training.Tactics.Solution.Play", "Play the line")
            }
          >
            {replay.playing ? (
              <IconPlayerPauseFilled size={16} />
            ) : (
              <IconPlayerPlayFilled size={16} />
            )}
          </ActionIcon>
          <ActionIcon
            variant="default"
            size="lg"
            onClick={() => replay.goTo(replay.ply + 1)}
            disabled={replay.ply >= length}
            aria-label={t("Training.Tactics.Solution.Next", "Next move")}
          >
            <IconChevronRight size={18} />
          </ActionIcon>
        </Group>
        <Button fullWidth leftSection={<IconTargetArrow size={16} />} onClick={onPractice}>
          {t("Training.Tactics.Solution.Practice", "Practice solution")}
        </Button>
      </Stack>
    </Paper>
  );
}
