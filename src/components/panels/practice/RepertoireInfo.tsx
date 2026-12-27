import {
  Alert,
  Box,
  Button,
  Divider,
  Group,
  Loader,
  Progress,
  ScrollArea,
  Stack,
  Text,
  ThemeIcon,
  Tooltip,
  UnstyledButton,
} from "@mantine/core";
import { useDebouncedValue } from "@mantine/hooks";
import {
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconInfoCircle,
  IconPlayerPlay,
} from "@tabler/icons-react";
import { makeFen } from "chessops/fen";
import { parseSan } from "chessops/san";
import { useAtomValue } from "jotai";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useStore } from "zustand";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { coverageMinGamesAtom, currentTabAtom, referenceDbAtom } from "@/state/atoms";
import { positionFromFen } from "@/utils/chessops";
import { type Opening, queryPositionMoves } from "@/utils/db";
import { roundKeepSum } from "@/utils/format";
import { isPrefix } from "@/utils/misc";
import {
  computeTreeCoverage,
  findBiggestGap,
  findNextGap,
  getStats,
  type PositionMove,
} from "@/utils/repertoire";
import {
  BLACK_STARTS_D4,
  BLACK_STARTS_E4,
  type RepertoireStart,
  WHITE_STARTS,
} from "@/utils/repertoireStarts";
import { getNodeAtPath, getTreeStructureHash, type TreeNode } from "@/utils/treeReducer";
import classes from "./RepertoireInfo.module.css";

/** Most played moves of the position whose next positions are read ahead. */
const PREFETCHED_MOVES = 10;

const NO_OPENINGS: Opening[] = [];

const openingGames = (op: Opening) => op.white + op.draw + op.black + (op.unknown ?? 0);

/** The positions after the most played moves, which the user will probably look at next. */
function likelyNextFens(fen: string, openings: readonly Opening[]): string[] {
  const [position] = positionFromFen(fen);
  if (!position) return [];
  return [...openings]
    .sort((a, b) => openingGames(b) - openingGames(a))
    .slice(0, PREFETCHED_MOVES)
    .flatMap((op) => {
      const move = parseSan(position, op.move);
      if (!move) return [];
      const next = position.clone();
      next.play(move);
      return [makeFen(next.toSetup())];
    });
}

function formatMoveNotation(halfMoves: number, san: string): string {
  const moveNum = Math.ceil(halfMoves / 2);
  const isWhite = halfMoves % 2 === 1;
  return `${moveNum}${isWhite ? "." : "..."} ${san}`;
}

function RepertoireInfo() {
  const { t } = useTranslation();
  const store = useContext(TreeStateContext)!;
  const root = useStore(store, (s) => s.root);
  const headers = useStore(store, (s) => s.headers);
  const position = useStore(store, (s) => s.position);
  const currentNode = useStore(store, (s) => s.currentNode());
  const goToMove = useStore(store, (s) => s.goToMove);
  const makeMove = useStore(store, (s) => s.makeMove);
  const makeMoves = useStore(store, (s) => s.makeMoves);
  const setStart = useStore(store, (s) => s.setStart);

  const referenceDb = useAtomValue(referenceDbAtom);
  const currentTab = useAtomValue(currentTabAtom);
  const queryOwner = currentTab?.value ?? "repertoire";
  const minGames = useAtomValue(coverageMinGamesAtom);

  const orientation = headers.orientation || "white";

  const stats = useStore(store, getStats);

  const rootStructureHash = useMemo(() => getTreeStructureHash(root), [root]);

  const fen = currentNode.fen;
  const [found, setFound] = useState<{ key: string; openings: Opening[] } | null>(null);
  const searchKey = `${referenceDb}|${fen}`;
  const loading = found?.key !== searchKey;
  // Positions already read answer at once: no loader flashes for them.
  const [slow] = useDebouncedValue(loading, 200);
  const rawOpenings = loading ? NO_OPENINGS : found.openings;

  useEffect(() => {
    if (!referenceDb) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      let openings: Opening[] = [];
      try {
        [openings] = await queryPositionMoves(referenceDb, [fen], `build:${queryOwner}`, signal);
        openings = openings.filter((op) => op.move !== "*");
      } catch {
        // Shown as a position without games.
      }
      if (signal.aborted) return;
      setFound({ key: searchKey, openings });
      const next = likelyNextFens(fen, openings);
      if (next.length > 0) {
        // Only fills the backend's memory; a failure here is found again when it matters.
        await queryPositionMoves(referenceDb, next, `build-next:${queryOwner}`, signal, true).catch(
          () => undefined,
        );
      }
    })();
    return () => controller.abort();
  }, [fen, referenceDb, queryOwner, searchKey]);

  const [coverageMap, setCoverageMap] = useState<Map<string, number>>(new Map());
  const [gamesMap, setGamesMap] = useState<Map<string, number>>(new Map());
  const [missingGamesMap, setMissingGamesMap] = useState<Map<string, number>>(new Map());
  const [coverageLoading, setCoverageLoading] = useState(false);
  const coverageVersionRef = useRef(0);

  const startPath = headers.start || [];
  const startPathKey = startPath.join(",");
  const hasStart = headers.start != null && headers.start.length > 0;
  const isBeforeStart =
    hasStart && position.length < startPath.length && isPrefix(position, startPath);
  const isEmptyTree = root.children.length === 0;

  useEffect(() => {
    if (!referenceDb) {
      setCoverageMap(new Map());
      setGamesMap(new Map());
      setMissingGamesMap(new Map());
      setCoverageLoading(false);
      return;
    }
    const version = ++coverageVersionRef.current;
    const controller = new AbortController();
    setCoverageLoading(true);
    computeTreeCoverage(
      root,
      orientation,
      referenceDb,
      minGames,
      startPath,
      controller.signal,
      `coverage:${queryOwner}`,
    )
      .then((result) => {
        if (!controller.signal.aborted && version === coverageVersionRef.current) {
          setCoverageMap(result.coverageMap);
          setGamesMap(result.gamesMap);
          setMissingGamesMap(result.missingGamesMap);
          setCoverageLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted && version === coverageVersionRef.current) {
          setCoverageLoading(false);
          setCoverageMap(new Map());
          setGamesMap(new Map());
          setMissingGamesMap(new Map());
        }
      });
    return () => controller.abort();
  }, [rootStructureHash, orientation, referenceDb, startPathKey, minGames, queryOwner]);

  const positionMoves = useMemo(() => {
    const total = rawOpenings.reduce((acc, op) => acc + openingGames(op), 0);

    const fromDb: PositionMove[] = rawOpenings
      .map((op) => {
        // Games without a result ("*") count as played, but not in the results bar.
        const finished = op.white + op.black + op.draw;
        const games = openingGames(op);
        const childIndex = currentNode.children.findIndex((c) => c.san === op.move);
        const inRepertoire = childIndex !== -1;
        const coveragePath = [...position, childIndex].join(",");
        const coverage = inRepertoire ? (coverageMap.get(coveragePath) ?? 0) : 0;

        return {
          san: op.move,
          games,
          totalGames: total,
          frequency: total > 0 ? games / total : 0,
          white: finished > 0 ? op.white / finished : 0,
          draw: finished > 0 ? op.draw / finished : 0,
          black: finished > 0 ? op.black / finished : 0,
          inRepertoire,
          coverage,
          childIndex,
        };
      })
      .sort((a, b) => b.frequency - a.frequency);

    // Include repertoire children not found in the DB
    const dbSans = new Set(rawOpenings.map((op) => op.move));
    const fromTree: PositionMove[] = currentNode.children
      .map((child, idx) => ({ child, idx }))
      .filter(
        (entry): entry is { child: TreeNode & { san: string }; idx: number } =>
          entry.child.san !== null && !dbSans.has(entry.child.san),
      )
      .map(({ child, idx }) => {
        const coveragePath = [...position, idx].join(",");
        return {
          san: child.san,
          games: 0,
          totalGames: total,
          frequency: 0,
          white: 0,
          draw: 0,
          black: 0,
          inRepertoire: true,
          coverage: coverageMap.get(coveragePath) ?? 0,
          childIndex: idx,
        };
      });

    return [...fromDb, ...fromTree];
  }, [rawOpenings, currentNode.children, position, coverageMap]);

  const isUserTurn =
    orientation === "white" ? currentNode.halfMoves % 2 === 0 : currentNode.halfMoves % 2 === 1;

  const handleMoveClick = useCallback(
    (move: PositionMove) => {
      if (move.inRepertoire) {
        goToMove([...position, move.childIndex]);
      } else {
        makeMove({ payload: move.san });
      }
    },
    [position, goToMove, makeMove],
  );

  const nextGap = useMemo(
    () => findNextGap(root, position, orientation, coverageMap, gamesMap, minGames),
    [root, position, orientation, coverageMap, gamesMap, minGames],
  );

  const biggestGap = useMemo(
    () =>
      findBiggestGap(
        root,
        orientation,
        coverageMap,
        gamesMap,
        missingGamesMap,
        minGames,
        startPath,
      ),
    [root, orientation, coverageMap, gamesMap, missingGamesMap, startPath, minGames],
  );

  const gapIsHere = biggestGap?.join() === position.join();

  if (!currentTab) return null;

  if (!referenceDb) {
    return (
      <Stack p="sm">
        <TreeStatsBar stats={stats} t={t} />
        <Alert icon={<IconInfoCircle />}>{t("Board.Practice.Build.NoRefDb")}</Alert>
      </Stack>
    );
  }

  return (
    <div className={classes.panel}>
      {isBeforeStart && (
        <Group justify="space-between" gap="xs" pt="xs">
          <Text fz="xs" c="dimmed">
            {t("Board.Practice.Build.BeforeStart")}
          </Text>
          <Button
            leftSection={<IconPlayerPlay size={14} />}
            variant="light"
            size="compact-xs"
            onClick={() => goToMove(startPath)}
          >
            {t("Board.Practice.Build.GoToStart")}
          </Button>
        </Group>
      )}

      {isEmptyTree && position.length === 0 && (
        <QuickStart
          orientation={orientation}
          onChoose={(moves) => {
            makeMoves({ payload: moves });
            setStart(Array(moves.length).fill(0));
          }}
        />
      )}

      {loading ? (
        <Stack align="center" justify="center" gap="xs" style={{ flex: 1, minHeight: 0 }}>
          {slow && (
            <>
              <Loader size="sm" />
              <Text fz="sm" c="dimmed">
                {t("Board.Practice.Build.Loading")}
              </Text>
            </>
          )}
        </Stack>
      ) : (
        <MovesView
          key={searchKey}
          isUserTurn={isUserTurn}
          halfMoves={currentNode.halfMoves + 1}
          positionMoves={positionMoves}
          onMoveClick={handleMoveClick}
          minGames={minGames}
        />
      )}

      <div className={classes.footer}>
        {!isEmptyTree && (
          <div className={classes.gaps}>
            {coverageLoading ? (
              <>
                <Loader size={12} />
                <Text fz="xs" c="dimmed">
                  {t("Board.Practice.Build.CoverageLoading", "Calculating your coverage…")}
                </Text>
              </>
            ) : gapIsHere && !nextGap ? (
              <Text fz="xs" c="dimmed" ta="center" truncate>
                {t("Board.Practice.Build.GapHere", "The gap is here: choose a move above.")}
              </Text>
            ) : nextGap || biggestGap ? (
              <>
                {nextGap && (
                  <GapButton
                    label={t("Board.Practice.Build.NextGap")}
                    path={nextGap}
                    root={root}
                    goToMove={goToMove}
                  />
                )}
                {biggestGap && !gapIsHere && biggestGap.join() !== nextGap?.join() && (
                  <GapButton
                    label={t("Board.Practice.Build.BiggestGap")}
                    path={biggestGap}
                    root={root}
                    goToMove={goToMove}
                  />
                )}
              </>
            ) : coverageMap.size === 0 ? null : (
              <>
                <ThemeIcon size="xs" color="green" variant="light" radius="xl">
                  <IconCheck size={12} />
                </ThemeIcon>
                <Text fz="xs" c="green" fw={500}>
                  {t("Board.Practice.Build.NoGapsFound")}
                </Text>
              </>
            )}
          </div>
        )}
        <TreeStatsBar stats={stats} t={t} />
      </div>
    </div>
  );
}

function QuickStart({
  orientation,
  onChoose,
}: {
  orientation: "white" | "black";
  onChoose: (moves: string[]) => void;
}) {
  const { t } = useTranslation();
  const groups: { label: string; starts: readonly RepertoireStart[] }[] =
    orientation === "white"
      ? [{ label: t("Board.Practice.Build.Presets"), starts: WHITE_STARTS }]
      : [
          {
            label: t("Board.Practice.Build.PresetsE4", "Quick start against 1.e4"),
            starts: BLACK_STARTS_E4,
          },
          {
            label: t("Board.Practice.Build.PresetsD4", "Quick start against 1.d4"),
            starts: BLACK_STARTS_D4,
          },
        ];
  return (
    <ScrollArea.Autosize
      mah="45%"
      pt="xs"
      type="auto"
      offsetScrollbars="y"
      style={{ flex: "none" }}
    >
      <Stack gap={6}>
        {groups.map(({ label, starts }) => (
          <div key={label}>
            <Text fz="xs" fw={600} mb={4}>
              {label}
            </Text>
            <Group gap={4}>
              {starts.map(({ id, name, moves }) => (
                <Tooltip key={id} label={moves} withArrow>
                  <Button
                    variant="default"
                    size="compact-xs"
                    onClick={() => onChoose(moves.split(" "))}
                  >
                    {t(`RepertoireStart.${id}`, name)}
                  </Button>
                </Tooltip>
              ))}
            </Group>
          </div>
        ))}
        <Text fz="xs" c="dimmed">
          {t("Board.Practice.Build.PresetsDesc")}
        </Text>
      </Stack>
    </ScrollArea.Autosize>
  );
}

function TreeStatsBar({
  stats,
  t,
}: {
  stats: { leafs: number; depth: number; total: number };
  t: ReturnType<typeof useTranslation>["t"];
}) {
  return (
    <Text fz="xs" c="dimmed" ta="center" truncate>
      {[
        `${t("Board.Practice.Variations")}: ${stats.leafs}`,
        `${t("Board.Practice.MaxDepth")}: ${stats.depth}`,
        `${t("Board.Practice.TotalMoves")}: ${stats.total}`,
      ].join(" · ")}
    </Text>
  );
}

function MovesView({
  isUserTurn,
  halfMoves,
  positionMoves,
  onMoveClick,
  minGames,
}: {
  isUserTurn: boolean;
  /** Half moves after playing one of these moves. */
  halfMoves: number;
  positionMoves: PositionMove[];
  onMoveClick: (move: PositionMove) => void;
  minGames: number;
}) {
  const { t } = useTranslation();
  const [showMore, setShowMore] = useState(false);

  // On the user's turn the chosen moves go first, in the order of the repertoire, and the others
  // stay at hand; on the opponent's, the moves too rare to prepare are the ones folded.
  const chosen = positionMoves
    .filter((m) => m.inRepertoire)
    .sort((a, b) => a.childIndex - b.childIndex);
  const hasResponses = chosen.length > 0;
  const showCoverage = !isUserTurn || hasResponses;
  let main = positionMoves;
  let more: PositionMove[] = [];
  if (isUserTurn) {
    if (hasResponses) {
      main = chosen;
      more = positionMoves.filter((m) => !m.inRepertoire);
    }
  } else {
    main = positionMoves.filter((m) => m.games >= minGames || m.inRepertoire);
    more = positionMoves.filter((m) => m.games < minGames && !m.inRepertoire);
  }
  const unfolded = showMore || main.length === 0;

  if (positionMoves.length === 0) {
    return (
      <Stack align="center" justify="center" style={{ flex: 1, minHeight: 0 }}>
        <Text c="dimmed" fz="sm" ta="center">
          {t("Board.Practice.Build.NoMovesFound")}
        </Text>
      </Stack>
    );
  }

  const title = isUserTurn
    ? t("Board.Practice.Build.YourResponse")
    : t("Board.Practice.Build.OpponentMoves");
  const row = (move: PositionMove, dimmed = false) => (
    <MoveRow
      key={move.san}
      move={move}
      halfMoves={halfMoves}
      onClick={() => onMoveClick(move)}
      dimmed={dimmed}
      showCoverage={showCoverage}
      minGames={minGames}
    />
  );

  return (
    <>
      <div
        className={`${classes.row} ${classes.header} ${showCoverage ? classes.withCoverage : ""}`}
      >
        <Text fz="xs" fw={600} truncate title={title}>
          {title}
        </Text>
        <Text fz="xs" c="dimmed" ta="center">
          %
        </Text>
        <Text fz="xs" c="dimmed" ta="center" truncate title={t("Common.Games")}>
          {t("Common.Games")}
        </Text>
        <Text fz="xs" c="dimmed" ta="center" truncate title={t("Board.Practice.Build.Results")}>
          {t("Board.Practice.Build.Results")}
        </Text>
        {showCoverage && (
          <Text
            fz="xs"
            c="dimmed"
            ta="center"
            truncate
            title={t("Board.Practice.Build.YourCoverage")}
          >
            {t("Board.Practice.Build.YourCoverage")}
          </Text>
        )}
      </div>
      <ScrollArea style={{ flex: 1, minHeight: 0 }} type="auto">
        {main.map((move) => row(move))}
        {main.length > 0 && more.length > 0 && (
          <UnstyledButton
            onClick={() => setShowMore((v) => !v)}
            aria-expanded={showMore}
            px="xs"
            py={4}
            w="100%"
          >
            <Group gap="xs" justify="center">
              <Divider style={{ flex: 1 }} />
              <Group gap={4} wrap="nowrap">
                {showMore ? (
                  <IconChevronDown size={12} color="var(--mantine-color-dimmed)" />
                ) : (
                  <IconChevronRight size={12} color="var(--mantine-color-dimmed)" />
                )}
                <Text fz="xs" c="dimmed">
                  {isUserTurn
                    ? t("Board.Practice.Build.OtherMoves", "Other options")
                    : t("Board.Practice.Build.RareMoves")}{" "}
                  ({more.length})
                </Text>
              </Group>
              <Divider style={{ flex: 1 }} />
            </Group>
          </UnstyledButton>
        )}
        {unfolded && more.map((move) => row(move, !isUserTurn))}
      </ScrollArea>
    </>
  );
}

function getCoverageColor(coverage: number): string {
  if (coverage <= 0) return "gray";
  if (coverage < 0.33) return "red";
  if (coverage < 0.67) return "yellow";
  return "green";
}

function MoveRow({
  move,
  halfMoves,
  onClick,
  dimmed,
  showCoverage,
  minGames,
}: {
  move: PositionMove;
  halfMoves: number;
  onClick: () => void;
  dimmed: boolean;
  showCoverage: boolean;
  minGames: number;
}) {
  const { t } = useTranslation();
  const pct = move.frequency > 0 ? `${(move.frequency * 100).toFixed(0)}%` : "—";
  const [wPct, dPct, bPct] = roundKeepSum([move.white * 100, move.draw * 100, move.black * 100]);

  return (
    <UnstyledButton
      onClick={onClick}
      className={`${classes.row} ${classes.moveRow} ${showCoverage ? classes.withCoverage : ""}`}
      style={{ opacity: dimmed ? 0.55 : 1 }}
    >
      <Group gap={4} wrap="nowrap" miw={0}>
        <Text fw={700} fz="sm" truncate>
          {formatMoveNotation(halfMoves, move.san)}
        </Text>
        {move.inRepertoire && (
          <ThemeIcon size="xs" color="green" variant="transparent">
            <IconCheck size={12} />
          </ThemeIcon>
        )}
      </Group>
      <Text fz="sm" c="dimmed" ta="center">
        {pct}
      </Text>
      <Text fz="sm" c="dimmed" ta="center" truncate>
        {move.games > 0 ? move.games.toLocaleString() : "—"}
      </Text>
      <Tooltip label={`${wPct}% / ${dPct}% / ${bPct}%`} position="top" withArrow>
        <Progress.Root size="lg" bd="1px solid var(--mantine-color-default-border)">
          <Progress.Section value={wPct} color="white">
            {wPct > 20 && (
              <Progress.Label c="black" px={0}>
                {wPct}
              </Progress.Label>
            )}
          </Progress.Section>
          <Progress.Section value={dPct} color="gray">
            {dPct > 20 && <Progress.Label px={0}>{dPct}</Progress.Label>}
          </Progress.Section>
          <Progress.Section value={bPct} color="dark">
            {bPct > 20 && <Progress.Label px={0}>{bPct}</Progress.Label>}
          </Progress.Section>
        </Progress.Root>
      </Tooltip>
      {showCoverage && (
        <Box>
          {move.games < minGames ? (
            <Tooltip label={t("Board.Practice.Build.RareTooltip")} withArrow>
              <Text fz="xs" c="dimmed" ta="center">
                N/A
              </Text>
            </Tooltip>
          ) : (
            <Progress
              value={move.inRepertoire ? Math.max(move.coverage * 100, 3) : 0}
              color={getCoverageColor(move.coverage)}
              size="sm"
              radius="xl"
            />
          )}
        </Box>
      )}
    </UnstyledButton>
  );
}

function GapButton({
  label,
  path,
  root,
  goToMove,
}: {
  label: string;
  path: number[];
  root: TreeNode;
  goToMove: (path: number[]) => void;
}) {
  const node = getNodeAtPath(root, path);
  const text = node.san ? `${label}: ${formatMoveNotation(node.halfMoves, node.san)}` : label;
  return (
    <Button
      variant="default"
      size="compact-xs"
      rightSection={<IconChevronRight size={12} />}
      title={text}
      onClick={() => goToMove(path)}
    >
      {text}
    </Button>
  );
}

export default RepertoireInfo;
