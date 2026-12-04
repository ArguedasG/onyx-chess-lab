import type { LocalEngine } from "@/utils/engines";
import {
  ActionIcon,
  Box,
  Button,
  Checkbox,
  Divider,
  Group,
  Loader,
  NumberInput,
  Paper,
  Portal,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  Tooltip,
} from "@mantine/core";
import { Modal } from "@/components/common/Modal";
import { useToggle } from "@mantine/hooks";
import { notifications } from "@mantine/notifications";
import {
  IconArrowsExchange,
  IconArrowLeft,
  IconEdit,
  IconFileExport,
  IconFileText,
  IconPlus,
  IconRefresh,
  IconSettings,
  IconTrophy,
  IconX,
  IconZoomCheck,
} from "@tabler/icons-react";
import { open, save } from "@tauri-apps/plugin-dialog";
import { writeTextFile } from "@tauri-apps/plugin-fs";
import type { DrawShape } from "@lichess-org/chessground/draw";
import type { Piece } from "chessops";
import { makeSquare, makeUci, parseUci } from "chessops";
import { INITIAL_FEN } from "chessops/fen";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { match } from "ts-pattern";
import { useNavigate } from "@tanstack/react-router";
import { useStore } from "zustand";
import type { GameMove, ModelGameBatchState, Outcome } from "@/bindings";
import {
  commands,
  type EngineLog,
  events,
  type GameConfig,
  type GameResult,
  type PlayerConfig,
} from "@/bindings";
import type { ChessgroundRef } from "@/chessground/Chessground";
import {
  activeTabAtom,
  botModelChoiceAtom,
  enginesAtom,
  flipBoardAfterMoveAtom,
  currentGameIdAtom,
  currentGameStateAtom,
  currentModelGameBatchIdAtom,
  currentPlayersAtom,
  currentPlayRunAtom,
  gameInputColorAtom,
  gameOpeningBookEnabledAtom,
  gameOpeningBookMaxPlyAtom,
  gameOpeningBookPathAtom,
  gamePlayer1SettingsAtom,
  gamePlayer2SettingsAtom,
  gameSameTimeControlAtom,
  botRatingsAtom,
  humanBotHistoryAtom,
  guidedLevelAtom,
  ratedBotGameAtom,
  sessionsAtom,
  humanBotMeasurementsAtom,
  modelGameBlackSettingsAtom,
  modelGameBatchSettingsAtom,
  modelGameWhiteSettingsAtom,
  tabsAtom,
} from "@/state/atoms";
import { trainingAreasAtom } from "@/state/trainingAreas";
import { useTwinLookup } from "@/state/savedTwins";
import { findTournamentGame, updateTournaments } from "@/state/tournaments";
import { recordUserGame } from "@/utils/tournaments/engine";
import { positionFromFen } from "@/utils/chessops";
import { getPGN } from "@/utils/chess";
import { serializeGameManifest } from "@/utils/gameManifest";
import {
  applyRatedGame,
  botRatingAt,
  EMPTY_BOT_RATINGS,
  type RatedRhythm,
  ratedGameBlocker,
  rhythmOfClock,
} from "@/utils/botRating";
import { saveBotGame } from "@/utils/botGamesDatabase";
import type { GuidedLevel } from "@/utils/guidedPlay";
import { accountPlayerNames } from "@/utils/players/accountSources";
import { buildHumanBotHistoryGame, EMPTY_HUMAN_BOT_HISTORY } from "@/utils/humanBotHistory";
import {
  buildMaiaEngineSettings,
  buildHumanBotEngineArgs,
  buildHumanBotEngineSettings,
  buildHumanBotPlay,
  buildHumanBotOpeningRepertoire,
  buildHumanBotTiming,
  buildHumanBotTraceHeaders,
  clampMaiaElo,
  getHumanBotProfile,
  HUMAN_BOT_CONFIG_VERSION,
  humanBotTimingForElo,
  isMaiaEngine,
  MAIA_ELO_MIN,
} from "@/utils/humanBots";
import {
  clampModelElo,
  humanModelEngines,
  isDscModel,
  startingRating,
} from "@/utils/preparation/humanModels";
import { profileBook, resolvePlay, resolveTwinProfile } from "@/utils/preparation/savedTwins";
import { type BotModel, resolveBotModel } from "@/utils/botModel";
import { TWIN_ELO_MAX, twinRepertoire, twinTiming } from "@/utils/preparation/twin";
import {
  buildHumanBotGameMeasurement,
  buildHumanBotMeasurementHeaders,
  type HumanBotMeasurementPlayer,
} from "@/utils/humanBotMeasurements";
import { getModelGameArtifactPaths, serializeModelGameArtifacts } from "@/utils/modelGame";
import { normalizeEngineGoMode } from "@/utils/enginePresets";
import { lowTimeThresholdSeconds, playGameEndSound, playLowTimeSound } from "@/utils/sound";
import { createTab } from "@/utils/tabs";
import { generateBasicMate } from "@/utils/basicMates";
import {
  isEndgameObjectiveMet,
  recordBasicMateAttempt,
  recordEndgameAttempt,
  type BasicMateId,
  type EndgamePosition,
  type TrainingObjective,
} from "@/utils/trainingAreas";
import { defaultTree, type GameHeaders, type TreeState } from "@/utils/treeReducer";
import { unwrap } from "@/utils/unwrap";
import EngineLogsView from "../common/EngineLogsView";
import FileInput from "../common/FileInput";
import GameInfo from "../common/GameInfo";
import GameNotation, { NotationZoneHeader } from "../common/GameNotation";
import MoveControls from "../common/MoveControls";
import { TreeStateContext } from "../common/TreeStateContext";
import Board from "./Board";
import BoardControls from "./BoardControls";
import { BasicMateResult } from "./BasicMateResult";
import EditingCard from "./EditingCard";
import {
  EndgameObjectivePanel,
  findObjectiveEngine,
  moveNumberAfter,
  useEndgameObjectiveWatch,
} from "./EndgameObjectiveWatch";
import HumanBotHistoryPanel from "./HumanBotHistoryPanel";
import BotGameSetup, { type UserColor } from "./BotGameSetup";
import { GuidedPlayPanel, useGuidedPlay } from "./GuidedPlay";
import RatedGameSelector, { formatPlayerRating } from "./RatedGameSelector";
import HumanBotMeasurementsPanel from "./HumanBotMeasurementsPanel";
import BotLeaguePanel from "./BotLeaguePanel";
import { ModelGameBatchProgress, ModelGameBatchSetup } from "./ModelGameBatchPanel";
import ModelGameExperimentHistory from "./ModelGameExperimentHistory";
import { OpponentForm, type OpponentSettings } from "./OpponentForm";
import { PanelHeader, PanelTitle } from "../tabs/RightColumn";
import TournamentGamePanel from "../tournaments/TournamentGamePanel";
import { TOURNAMENT_HEADERS } from "../tournaments/useTournamentGameLauncher";

function gameResultToOutcome(result: GameResult): Outcome {
  if (result.type === "whiteWins") return "1-0";
  if (result.type === "blackWins") return "0-1";
  return "1/2-1/2";
}

type BackendMove = { uci: string; clock: number | null };
type GamePlayers = { white: OpponentSettings; black: OpponentSettings };

type ModelGameRun = {
  config: GameConfig;
  players: GamePlayers;
  source: TreeState;
};

function snapshotTreeState(state: TreeState): TreeState {
  return structuredClone({
    root: state.root,
    headers: state.headers,
    position: state.position,
    dirty: state.dirty,
    report: state.report,
  });
}

function isEngineControlled(settings: OpponentSettings): boolean {
  return settings.type === "engine" || settings.type === "humanBot";
}

function hasConfiguredPlayer(settings: OpponentSettings): boolean {
  if (settings.type === "human") return true;
  if (settings.type === "humanBot") {
    return Boolean(settings.engine && isMaiaEngine(settings.engine));
  }
  return Boolean(settings.engine);
}

function toMeasurementPlayer(
  settings: OpponentSettings,
  humanTimingOverride: boolean | undefined,
  model: { model: BotModel; engine: LocalEngine } | null,
): HumanBotMeasurementPlayer | null {
  if (settings.type !== "humanBot" || settings.twin) return null;
  return {
    profile: getHumanBotProfile(settings.profileId),
    modelId: model?.model,
    modelVersion: (model?.engine ?? settings.engine)?.version ?? null,
    humanTimingEnabled: humanTimingOverride ?? settings.humanTiming ?? true,
    timeControl: settings.timeControl,
  };
}

/** The human and the catalog bot of the setup, whatever their colors; `null` otherwise. */
function getSetupBotMatch(first: OpponentSettings, second: OpponentSettings) {
  const pair =
    first.type === "human" && second.type === "humanBot"
      ? { player: first, bot: second }
      : second.type === "human" && first.type === "humanBot"
        ? { player: second, bot: first }
        : null;
  return pair && pair.bot.type === "humanBot" && !pair.bot.twin
    ? { player: pair.player, bot: pair.bot }
    : null;
}

function getHumanBotHistoryMatch(players: { white: OpponentSettings; black: OpponentSettings }) {
  // A twin is not a catalogue profile: its games stay out of the bot history.
  if (
    (players.white.type === "humanBot" && players.white.twin) ||
    (players.black.type === "humanBot" && players.black.twin)
  )
    return null;
  if (players.white.type === "human" && players.black.type === "humanBot") {
    return {
      player: players.white,
      playerColor: "white" as const,
      bot: players.black,
      botColor: "black" as const,
    };
  }
  if (players.black.type === "human" && players.white.type === "humanBot") {
    return {
      player: players.black,
      playerColor: "black" as const,
      bot: players.white,
      botColor: "white" as const,
    };
  }
  return null;
}

function mapBackendMoves(moves: { uci: string; clock: bigint | null }[]): BackendMove[] {
  return moves.map((m) => ({
    uci: m.uci,
    clock: m.clock !== null ? Number(m.clock) : null,
  }));
}

function BoardGame({ generatorMode = false }: { generatorMode?: boolean }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const activeTab = useAtomValue(activeTabAtom);
  const setActiveTab = useSetAtom(activeTabAtom);

  const [editingMode, toggleEditingMode] = useToggle();
  const [selectedPiece, setSelectedPiece] = useState<Piece | null>(null);
  const [isStarting, setIsStarting] = useState(false);
  const [manualSetup, setManualSetup] = useState(false);
  const [isAborting, setIsAborting] = useState(false);
  const [humanHasMoved, setHumanHasMoved] = useState(false);
  const [batchActionBusy, setBatchActionBusy] = useState(false);

  const [inputColor, setInputColor] = useAtom(gameInputColorAtom);
  function cycleColor() {
    setInputColor((prev) =>
      match(prev)
        .with("white", () => "black" as const)
        .with("black", () => "random" as const)
        .with("random", () => "white" as const)
        .exhaustive(),
    );
  }

  const [player1Settings, setPlayer1Settings] = useAtom(
    generatorMode ? modelGameWhiteSettingsAtom : gamePlayer1SettingsAtom,
  );
  const [player2Settings, setPlayer2Settings] = useAtom(
    generatorMode ? modelGameBlackSettingsAtom : gamePlayer2SettingsAtom,
  );
  const [batchSettings, setBatchSettings] = useAtom(modelGameBatchSettingsAtom);
  const [batchId, setBatchId] = useAtom(currentModelGameBatchIdAtom);
  const [batchState, setBatchState] = useState<ModelGameBatchState | null>(null);
  const [requestedExperimentId, setRequestedExperimentId] = useState<string | null>(null);

  function swapModelGameColors() {
    if (!generatorMode) return;
    const whiteSettings = structuredClone(player1Settings);
    const blackSettings = structuredClone(player2Settings);
    setPlayer1Settings(blackSettings);
    setPlayer2Settings(whiteSettings);
  }

  function getPlayers() {
    if (generatorMode) {
      return { white: player1Settings, black: player2Settings };
    }
    let isPlayer1White = inputColor === "white";

    if (inputColor === "random") {
      isPlayer1White = Math.random() > 0.5;
    }

    return {
      white: isPlayer1White ? player1Settings : player2Settings,
      black: isPlayer1White ? player2Settings : player1Settings,
    };
  }

  const store = useContext(TreeStateContext)!;
  const root = useStore(store, (s) => s.root);
  const headers = useStore(store, (s) => s.headers);
  const trainingReturn =
    headers.other?.ChessLabTrainingArea === "tactics"
      ? { to: "/training/tactics" as const, label: t("Training.BackToTactics", "Back to tactics") }
      : headers.other?.ChessLabTrainingArea === "openings"
        ? {
            to: "/training/openings" as const,
            label: t("Training.BackToOpenings", "Back to openings"),
          }
        : headers.other?.ChessLabTrainingArea === "endgames"
          ? {
              to: "/training/endgames" as const,
              label: t("Training.BackToEndgames", "Back to endgames"),
            }
          : null;
  // A tournament game (9.2): its pairing fixes the opponent, the clock and the colors.
  const tournamentId = generatorMode ? undefined : headers.other?.[TOURNAMENT_HEADERS.id];
  const tournamentGameId = generatorMode ? undefined : headers.other?.[TOURNAMENT_HEADERS.game];
  const inTournament = Boolean(tournamentId && tournamentGameId);
  const [trainingAreas, setTrainingAreas] = useAtom(trainingAreasAtom);
  const endgamePositionId = headers.other?.ChessLabEndgamePositionId;
  const endgamePosition = endgamePositionId
    ? trainingAreas.endgames.positions[endgamePositionId]
    : undefined;
  const endgameStudentColor = headers.other?.ChessLabEndgameStudentColor as
    | "white"
    | "black"
    | undefined;
  const endgameObjective = (endgamePosition?.objective ??
    headers.other?.ChessLabEndgameObjective ??
    "unknown") as TrainingObjective;
  const endgameSuccess = endgameStudentColor
    ? isEndgameObjectiveMet(endgameObjective, headers.result, endgameStudentColor)
    : null;
  const basicMateId = headers.other?.ChessLabEndgameBasicMate as BasicMateId | undefined;
  const [basicMateTimeMs, setBasicMateTimeMs] = useState<number | null>(null);
  const setFen = useStore(store, (s) => s.setFen);
  const setHeaders = useStore(store, (s) => s.setHeaders);
  const setResult = useStore(store, (s) => s.setResult);
  const appendMove = useStore(store, (s) => s.appendMove);
  const resetTree = useStore(store, (s) => s.reset);
  const setTreeState = useStore(store, (s) => s.setState);

  const [, setTabs] = useAtom(tabsAtom);
  const autoFlipBoard = useAtomValue(flipBoardAfterMoveAtom);

  const boardRef = useRef(null);
  const cgRef = useRef<ChessgroundRef>(null);
  const [gameState, setGameState] = useAtom(currentGameStateAtom);
  const [players, setPlayers] = useAtom(currentPlayersAtom);
  const [playRun, setPlayRun] = useAtom(currentPlayRunAtom);

  const [whiteTime, setWhiteTime] = useState<number | null>(null);
  const [blackTime, setBlackTime] = useState<number | null>(null);
  const [gameId, setGameId] = useAtom(currentGameIdAtom);
  const setHistory = useSetAtom(humanBotHistoryAtom);
  const twinLookup = useTwinLookup();
  const setMeasurements = useSetAtom(humanBotMeasurementsAtom);
  const historySavedRef = useRef(false);
  const [ratedPreference, setRatedPreference] = useAtom(ratedBotGameAtom);
  const [guidedLevel, setGuidedLevel] = useAtom(guidedLevelAtom);
  /** The help of the game in progress, fixed when it starts. */
  const [gameGuidedLevel, setGameGuidedLevel] = useState<GuidedLevel>("off");
  const [botRatings, setBotRatings] = useAtom(botRatingsAtom);
  const sessions = useAtomValue(sessionsAtom);
  /** The rating at stake in the current game: its rhythm and the bot's rating there. */
  const gameRatingRef = useRef<{
    rhythm: RatedRhythm;
    botRating: number;
    model?: BotModel;
  } | null>(null);
  // Read when a game ends, without subscribing the game listeners to them again.
  const ratingContextRef = useRef({ botRatings, sessions, t });
  ratingContextRef.current = { botRatings, sessions, t };
  const discardGameResultRef = useRef(false);
  const modelGameRunRef = useRef<ModelGameRun | null>(null);
  const singleExperimentIdRef = useRef<string | null>(null);
  const singleExperimentFinalizedRef = useRef(false);
  const endgameStartedAtRef = useRef(Date.now());
  const endgameAttemptRecordedRef = useRef(false);
  const endgameAutoStartAttemptedRef = useRef(false);
  const storedEngines = useAtomValue(enginesAtom);
  const objectiveEngine = useMemo(() => findObjectiveEngine(storedEngines), [storedEngines]);
  /** The installed engine of each human model, for twins. */
  const humanModels = useMemo(
    () =>
      humanModelEngines(
        (storedEngines ?? []).filter((engine): engine is LocalEngine => engine.type === "local"),
      ),
    [storedEngines],
  );
  const botModelChoice = useAtomValue(botModelChoiceAtom);
  /** The model and engine a catalog bot plays with, given the Maia chosen for it. */
  const botModelFor = useCallback(
    (selected: LocalEngine | null | undefined) =>
      resolveBotModel(
        (storedEngines ?? []).filter((engine): engine is LocalEngine => engine.type === "local"),
        botModelChoice,
        selected,
      ),
    [storedEngines, botModelChoice],
  );
  // For the end-of-game effect, which should not subscribe again when the engines change.
  const botModelForRef = useRef(botModelFor);
  botModelForRef.current = botModelFor;
  const endgameOpponent = players.white.type === "human" ? players.black : players.white;

  /** Version and model of the bot's engine for its game tags. */
  function botModelHeaderArgs(
    resolved: ReturnType<typeof botModelFor>,
    selected: LocalEngine | null | undefined,
  ): [string | undefined, BotModel | undefined] {
    return [resolved?.engine.version ?? selected?.version, resolved?.model];
  }
  const endgameWatch = useEndgameObjectiveWatch({
    gameId,
    active:
      !generatorMode &&
      headers.other?.ChessLabTrainingArea === "endgames" &&
      gameState !== "settingUp",
    startFen: root.fen,
    studentColor: endgameStudentColor,
    objective: endgameObjective,
    trustOpponentEval:
      endgameOpponent.type === "engine" &&
      Boolean(endgameOpponent.engine) &&
      !isMaiaEngine(endgameOpponent.engine!),
    engine: objectiveEngine,
  });

  const [logsOpened, toggleLogsOpened] = useToggle();
  const [botLeagueOpened, toggleBotLeagueOpened] = useToggle();
  const [logsColor, setLogsColor] = useState<"white" | "black">("white");
  const [engineLogs, setEngineLogs] = useState<EngineLog[]>([]);
  const [openingBookPath, setOpeningBookPath] = useAtom(gameOpeningBookPathAtom);
  const [openingBookEnabled, setOpeningBookEnabled] = useAtom(gameOpeningBookEnabledAtom);
  const [openingBookMaxPly, setOpeningBookMaxPly] = useAtom(gameOpeningBookMaxPlyAtom);

  useEffect(() => {
    if (!generatorMode || !batchId) {
      setBatchState(null);
      return;
    }

    let disposed = false;
    commands
      .getModelGameBatch(batchId)
      .then((result) => {
        if (disposed) return;
        if (result.status === "ok") {
          setBatchState(result.data);
        } else {
          setBatchId(null);
          setBatchState(null);
        }
      })
      .catch(() => {
        if (!disposed) {
          setBatchId(null);
          setBatchState(null);
        }
      });

    const unlisten = events.modelGameBatchEvent.listen(({ payload }) => {
      if (payload.state.batchId === batchId) {
        setBatchState(payload.state);
      }
    });

    return () => {
      disposed = true;
      unlisten.then((stop) => stop());
    };
  }, [batchId, generatorMode, setBatchId]);

  const whiteIsEngineControlled = isEngineControlled(players.white);
  const blackIsEngineControlled = isEngineControlled(players.black);
  const hasEngine = whiteIsEngineControlled || blackIsEngineControlled;

  const isPlayerVsEngine =
    (players.white.type === "human" && blackIsEngineControlled) ||
    (players.black.type === "human" && whiteIsEngineControlled);
  const isPlayerVsHumanBot = getHumanBotHistoryMatch(players) !== null;

  const setupBotMatch = getSetupBotMatch(player1Settings, player2Settings);
  const setupBotProfile = setupBotMatch ? getHumanBotProfile(setupBotMatch.bot.profileId) : null;
  const ratedBlocker = ratedGameBlocker({
    againstCatalogBot: setupBotMatch !== null,
    // Tournament games are played without help and with the bot's own repertoire.
    guided: !inTournament && guidedLevel !== "off",
    fromStartPosition: root.fen === INITIAL_FEN && root.children.length === 0,
    playerClock: setupBotMatch?.player.timeControl,
    botClock: setupBotMatch?.bot.timeControl,
    openingBook: !inTournament && openingBookEnabled && Boolean(openingBookPath),
    verifier: objectiveEngine !== null,
  });
  const setupClockRhythm = setupBotMatch?.player.timeControl
    ? rhythmOfClock(setupBotMatch.player.timeControl)
    : null;
  const setupRhythm: RatedRhythm | null =
    ratedBlocker === null && setupClockRhythm && setupClockRhythm !== "bullet"
      ? setupClockRhythm
      : null;

  // Warn the human once per game when their clock enters the low-time zone.
  const lowTimeWarnedRef = useRef({ white: false, black: false });
  useEffect(() => {
    lowTimeWarnedRef.current = { white: false, black: false };
  }, [gameId]);
  useEffect(() => {
    if (gameState !== "playing" || !isPlayerVsEngine) return;
    for (const color of ["white", "black"] as const) {
      const player = players[color];
      const remaining = color === "white" ? whiteTime : blackTime;
      if (player.type !== "human" || !player.timeControl || remaining === null) continue;
      const threshold = lowTimeThresholdSeconds(player.timeControl.seconds / 1000) * 1000;
      if (remaining > 0 && remaining < threshold && !lowTimeWarnedRef.current[color]) {
        lowTimeWarnedRef.current[color] = true;
        playLowTimeSound();
      }
    }
  }, [gameState, isPlayerVsEngine, players, whiteTime, blackTime]);

  // A light end-of-game signal: a sound and a short toast, plus a red ring on a mated king.
  const announceGameEnd = (result: GameResult) => {
    const humanColors = (["white", "black"] as const).filter(
      (color) => players[color].type === "human",
    );
    const winner =
      result.type === "whiteWins" ? "white" : result.type === "blackWins" ? "black" : null;
    const perspective = humanColors.length === 1 ? humanColors[0] : null;
    const kind = !winner ? "draw" : !perspective || perspective === winner ? "win" : "loss";
    playGameEndSound(kind);
    const message = !winner
      ? t("Game.End.Draw", "Draw.")
      : perspective
        ? perspective === winner
          ? t("Game.End.YouWon", "You won!")
          : t("Game.End.YouLost", "You lost.")
        : winner === "white"
          ? t("Game.End.WhiteWins", "White wins.")
          : t("Game.End.BlackWins", "Black wins.");
    notifications.show({
      title: t(`Game.End.Reason.${result.reason}`),
      message,
      color: kind === "win" ? "green" : kind === "loss" ? "red" : "gray",
      autoClose: 4000,
    });
  };

  const announceGameEndRef = useRef(announceGameEnd);
  announceGameEndRef.current = announceGameEnd;

  const currentFen = useStore(store, (s) => s.currentNode().fen);
  const matedKingShapes: DrawShape[] = useMemo(() => {
    if (gameState !== "gameOver") return [];
    const [pos] = positionFromFen(currentFen);
    if (!pos || !pos.isCheckmate()) return [];
    const king = pos.board.kingOf(pos.turn);
    return king === undefined ? [] : [{ orig: makeSquare(king), brush: "red" }];
  }, [currentFen, gameState]);

  // Guided play (I-52): a short search on the player's turn, with the hint they ask for.
  const guidedActive = gameState === "playing" && gameGuidedLevel !== "off";
  const guidedPlayerColor = getHumanBotHistoryMatch(players)?.playerColor ?? null;
  const guidedPlayerToMove =
    guidedPlayerColor !== null &&
    (currentFen.split(" ")[1] === "b" ? "black" : "white") === guidedPlayerColor;
  const guided = useGuidedPlay({
    active: guidedActive,
    fen: currentFen,
    playerToMove: guidedPlayerToMove,
    engine: objectiveEngine,
  });
  const boardShapes = useMemo(
    () => [...matedKingShapes, ...guided.shapes],
    [guided.shapes, matedKingShapes],
  );
  const canAbortBeforeFirstMove =
    !generatorMode && isPlayerVsHumanBot && gameState === "playing" && !humanHasMoved;

  const orientation = headers.orientation || "white";
  const toggleOrientation = useCallback(() => {
    setHeaders({
      ...headers,
      fen: root.fen,
      orientation: orientation === "black" ? "white" : "black",
    });
  }, [headers, orientation, root.fen, setHeaders]);

  const fetchEngineLogs = useCallback(async () => {
    if (!gameId || !hasEngine) return;
    let color = logsColor;
    if (players.white.type === "human" && blackIsEngineControlled) {
      color = "black";
    } else if (players.black.type === "human" && whiteIsEngineControlled) {
      color = "white";
    }
    const result = await commands.getGameEngineLogs(gameId, color);
    if (result.status === "ok") {
      setEngineLogs(result.data);
    }
  }, [
    gameId,
    logsColor,
    hasEngine,
    players.white.type,
    players.black.type,
    whiteIsEngineControlled,
    blackIsEngineControlled,
  ]);

  useEffect(() => {
    if (logsOpened) {
      fetchEngineLogs();
    }
  }, [logsOpened, fetchEngineLogs]);

  const syncTreeWithMoves = useCallback(
    (backendMoves: BackendMove[]) => {
      const treeMoves: string[] = [];
      let node = root;
      while (node.children.length > 0) {
        node = node.children[0];
        if (node.move) {
          treeMoves.push(makeUci(node.move));
        }
      }

      let needsReset = false;
      for (let i = 0; i < treeMoves.length; i++) {
        if (i >= backendMoves.length || treeMoves[i] !== backendMoves[i].uci) {
          needsReset = true;
          break;
        }
      }

      if (needsReset) {
        setFen(root.fen);
        for (const move of backendMoves) {
          const parsed = parseUci(move.uci);
          if (parsed) {
            appendMove({
              payload: parsed,
              clock: move.clock !== null ? Number(move.clock) : undefined,
            });
          }
        }
        return true;
      }

      if (backendMoves.length > treeMoves.length) {
        for (let i = treeMoves.length; i < backendMoves.length; i++) {
          const move = backendMoves[i];
          const parsed = parseUci(move.uci);
          if (parsed) {
            appendMove({
              payload: parsed,
              clock: move.clock !== null ? Number(move.clock) : undefined,
            });
          }
        }
        return true;
      }

      return false;
    },
    [root, setFen, appendMove],
  );

  function changeToAnalysisMode() {
    setTabs((prev) =>
      prev.map((tab) => (tab.value === activeTab ? { ...tab, type: "analysis" } : tab)),
    );
  }

  const [pos, error] = useMemo(() => {
    let node = root;
    while (node.children.length > 0) {
      node = node.children[0];
    }
    return positionFromFen(node.fen);
  }, [root]);

  /** The saved or session twin of a side and the profile its clock uses. */
  function resolveTwin(settings: OpponentSettings) {
    if (settings.type !== "humanBot" || !settings.twin) return null;
    const twin = twinLookup.get(settings.twin.id);
    if (!twin) return null;
    const rhythm = settings.timeControl ? rhythmOfClock(settings.timeControl) : null;
    const resolved = resolveTwinProfile(twin, rhythm, settings.twin.profile ?? "auto");
    if (!resolved) return null;
    // The model and rating it plays with: its level's among the installed ones by default.
    const play = resolvePlay(resolved.profile, new Set(humanModels.keys()));
    return { twin, profile: resolved.profile, play };
  }

  /**
   * The rating a bot side plays at: a twin's player's own rating (its model may use another
   * scale) or its catalogue profile's.
   */
  function botElo(settings: OpponentSettings & { type: "humanBot" }) {
    if (!settings.twin) return getHumanBotProfile(settings.profileId).elo;
    const resolved = resolveTwin(settings);
    return resolved?.profile.rating ?? resolved?.play.elo ?? settings.twin.elo;
  }

  /**
   * The rating shown for a bot side: a twin's profile already belongs to the rhythm, while a
   * catalogue bot's Elo is a blitz level converted to the rhythm of the human's clock.
   */
  function shownBotElo(
    settings: OpponentSettings & { type: "humanBot" },
    opponent: OpponentSettings,
  ) {
    if (settings.twin) return botElo(settings);
    const clock =
      (opponent.type === "human" ? opponent.timeControl : undefined) ?? settings.timeControl;
    return botRatingAt(botElo(settings), clock ? rhythmOfClock(clock) : "blitz");
  }

  function toPlayerConfig(
    settings: OpponentSettings,
    opponentSettings: OpponentSettings,
    color: "white" | "black",
  ): PlayerConfig {
    if (settings.type === "human") {
      return {
        type: "human",
        name: settings.name ?? "Player",
      };
    }

    if (settings.type === "humanBot" && settings.twin) {
      const twin = settings.twin;
      // A saved or session twin plays with the profile of the game's rhythm; a twin of version 1
      // whose book is gone plays as Maia at its rating.
      const resolved = resolveTwin(settings);
      const play = resolved?.play ?? {
        elo: twin.elo,
        aggression: twin.style?.aggression ?? 0,
        simplification: twin.style?.simplification ?? 0,
        temperature: 1,
        model: "maia3" as const,
      };
      // DSC takes the player's rating on its own scale and needs no strength filter; above
      // Maia's range the filter (I-48) plays the rest, as for the catalogue.
      const dsc = isDscModel(play.model);
      const modelEngine = humanModels.get(play.model) ?? settings.engine;
      const targetElo = dsc
        ? clampModelElo(play.model, play.elo)
        : Math.max(MAIA_ELO_MIN, Math.min(TWIN_ELO_MAX, Math.trunc(play.elo)));
      const elo = dsc ? targetElo : clampMaiaElo(targetElo);
      // Thinking times follow the player's level on Maia's scale.
      const timingElo =
        dsc && resolved
          ? startingRating("maia3", resolved.profile.platform, resolved.profile.rating ?? elo)
          : targetElo;
      const opponentElo = opponentSettings.type === "humanBot" ? botElo(opponentSettings) : elo;
      const book = resolved
        ? twinRepertoire(
            profileBook(resolved.profile, color),
            color,
            `${resolved.twin.id}-${resolved.profile.key}`,
            resolved.twin.bookPlies,
          )
        : null;
      const timingMode = resolved?.twin.timing ?? "player";
      const timing =
        settings.timeControl && timingMode !== "none"
          ? timingMode === "catalog"
            ? { ...humanBotTimingForElo(timingElo), fixedRhythm: false }
            : twinTiming(
                resolved?.twin.thinking ?? twin.thinking,
                rhythmOfClock(settings.timeControl),
                humanBotTimingForElo(timingElo),
              ).config
          : null;
      // Sampling from Maia's policy with the profile's temperature (1 by default: as often as a
      // player of that rating would). Its style reweighs the candidates like a catalogue
      // profile's; with Stockfish the bot applies the temperature itself.
      // DSC samples by itself at the profile's temperature, on the scale of Lichess ratings the
      // twin was measured with, and with the rhythm of the game.
      const rhythm = settings.timeControl
        ? rhythmOfClock(settings.timeControl)
        : resolved && resolved.profile.key !== "general"
          ? resolved.profile.key
          : "blitz";
      const withSampling = dsc || !objectiveEngine;
      const options = [
        ...(modelEngine?.settings ?? []).filter(
          (setting) =>
            ![
              "Elo",
              "SelfElo",
              "OppoElo",
              "Temperature",
              "TopP",
              "MultiPV",
              "RatingSystem",
              "TimeControl",
            ].includes(setting.name),
        ),
        { name: "Elo", value: elo },
        { name: "SelfElo", value: elo },
        {
          name: "OppoElo",
          value: dsc ? clampModelElo(play.model, opponentElo) : clampMaiaElo(opponentElo),
        },
        { name: "Temperature", value: withSampling ? play.temperature : 1 },
        { name: "TopP", value: 1 },
        { name: "MultiPV", value: 1 },
        ...(dsc
          ? [
              { name: "RatingSystem", value: "lichess" },
              { name: "TimeControl", value: rhythm },
            ]
          : []),
      ];
      return {
        type: "engine",
        name: t("Preparation.Twin.Name", "Twin of {{name}}", { name: twin.name }),
        path: modelEngine?.path ?? "",
        version: modelEngine?.version ?? "",
        presetCategory: "humanLike",
        targetElo,
        seed: settings.seed ?? null,
        args: buildHumanBotEngineArgs(modelEngine?.args ?? []),
        options: options.map((setting) => ({
          name: setting.name,
          value: setting.value?.toString() ?? "",
        })),
        openingRepertoire: book,
        botPlay:
          objectiveEngine && !dsc
            ? {
                aggression: play.aggression,
                simplification: play.simplification,
                elo: targetElo,
                temperature: play.temperature,
                topP: 1,
                verifierPath: objectiveEngine.path,
                verifierArgs: objectiveEngine.args ?? [],
              }
            : null,
        humanTiming: settings.humanTiming === false ? null : timing,
        go: settings.timeControl ? null : { t: "Depth", c: 1 },
      };
    }

    if (settings.type === "humanBot") {
      const profile = getHumanBotProfile(settings.profileId);
      // Automatic: DSC at its calibrated rating when installed, else the chosen Maia.
      const botModel = botModelFor(settings.engine);
      const botEngine = botModel?.engine ?? settings.engine;
      const opponentElo =
        opponentSettings.type === "humanBot"
          ? getHumanBotProfile(opponentSettings.profileId).elo
          : opponentSettings.type === "engine"
            ? (opponentSettings.targetElo ?? opponentSettings.engine?.elo ?? profile.elo)
            : profile.elo;
      const engineSettings = buildHumanBotEngineSettings(
        profile,
        opponentElo,
        botEngine?.settings ?? [],
        botModel?.model,
      );

      return {
        type: "engine",
        name: profile.name,
        path: botEngine?.path ?? "",
        version: botEngine?.version ?? "",
        presetCategory: "humanLike",
        targetElo: profile.elo,
        seed: settings.seed ?? null,
        args: buildHumanBotEngineArgs(botEngine?.args ?? []),
        options: engineSettings.map((setting) => ({
          name: setting.name,
          value: setting.value?.toString() ?? "",
        })),
        openingRepertoire: buildHumanBotOpeningRepertoire(profile),
        // The generator plays the bot as in a real game (style and Stockfish filter), so what it
        // measures is the bot a user faces; without a verifier it falls back to plain Maia.
        botPlay:
          generatorMode && !objectiveEngine ? null : buildHumanBotPlay(profile, objectiveEngine),
        humanTiming: generatorMode
          ? null
          : settings.humanTiming === false
            ? null
            : buildHumanBotTiming(profile),
        go: settings.timeControl ? null : { t: "Depth", c: 1 },
      };
    }

    const maia = Boolean(settings.engine && isMaiaEngine(settings.engine));
    const targetElo = clampMaiaElo(settings.targetElo ?? 1500);
    const engineSettings = maia
      ? buildMaiaEngineSettings(
          targetElo,
          settings.engineSettings ?? settings.engine?.settings ?? [],
        )
      : (settings.engineSettings ?? settings.engine?.settings ?? []);

    return {
      type: "engine",
      name: settings.engine?.name ?? "Engine",
      path: settings.engine?.path ?? "",
      version: settings.engine?.version ?? "",
      presetCategory: maia ? "humanLike" : (settings.presetId ?? "custom"),
      targetElo: maia
        ? targetElo
        : settings.presetId === "limited"
          ? (settings.targetElo ?? 1800)
          : null,
      seed: settings.seed ?? null,
      args: maia
        ? buildHumanBotEngineArgs(settings.engine?.args ?? [])
        : (settings.engine?.args ?? []),
      options: engineSettings.map((s) => ({
        name: s.name,
        value: s.name === "MultiPV" ? "1" : (s.value?.toString() ?? ""),
      })),
      // Only endgame training uses the tablebase defense, even if the setting stays stored.
      tablebaseDefense:
        !maia && settings.tablebaseDefense && headers.other?.ChessLabTrainingArea === "endgames"
          ? true
          : null,
      go: settings.timeControl
        ? null
        : maia
          ? { t: "Depth", c: 1 }
          : normalizeEngineGoMode(settings.go, settings.engine?.name),
    };
  }

  function getTreeMoves(): string[] {
    const moves: string[] = [];
    let node = root;
    while (node.children.length > 0) {
      node = node.children[0];
      if (node.move) {
        moves.push(makeUci(node.move));
      }
    }
    return moves;
  }

  /** FEN the generated game starts from: the end of the source mainline. */
  function getStartFen(): string {
    let node = root;
    while (node.children.length > 0) node = node.children[0];
    return node.fen;
  }

  async function startGame() {
    if (isStarting) return;
    toggleEditingMode(false);
    const playerSettings = getPlayers();
    const initialMoves = getTreeMoves();

    const config: GameConfig = {
      white: toPlayerConfig(playerSettings.white, playerSettings.black, "white"),
      black: toPlayerConfig(playerSettings.black, playerSettings.white, "black"),
      whiteTimeControl: playerSettings.white.timeControl
        ? {
            initialTime: playerSettings.white.timeControl.seconds,
            increment: playerSettings.white.timeControl.increment ?? 0,
          }
        : null,
      blackTimeControl: playerSettings.black.timeControl
        ? {
            initialTime: playerSettings.black.timeControl.seconds,
            increment: playerSettings.black.timeControl.increment ?? 0,
          }
        : null,
      initialFen: root.fen === INITIAL_FEN ? null : root.fen,
      initialMoves,
      openingBook:
        !inTournament && openingBookEnabled && openingBookPath
          ? { path: openingBookPath, maxPly: Math.max(1, openingBookMaxPly) }
          : null,
    } as GameConfig;

    if (generatorMode) {
      modelGameRunRef.current = {
        config: structuredClone(config),
        players: structuredClone(playerSettings),
        source: snapshotTreeState(store.getState()),
      };
    }

    if (generatorMode && batchSettings.enabled) {
      await launchModelGameBatch(config);
    } else {
      // A game with random colors gets its rematch with the colors swapped.
      await launchConfiguredGame(config, playerSettings, {
        randomColors: inputColor === "random",
      });
    }
  }

  async function launchModelGameBatch(config: GameConfig) {
    if (!activeTab) return;
    setIsStarting(true);
    const newBatchId = `${activeTab}-batch-${Date.now()}`;
    try {
      const state = unwrap(
        await commands.startModelGameBatch(newBatchId, {
          ownerId: activeTab,
          gameConfig: config,
          gameCount: batchSettings.gameCount,
          alternateColors: batchSettings.alternateColors,
          openingSuite: batchSettings.openingSuite ?? false,
          seedStep: batchSettings.seedStep,
          requestedConcurrency: batchSettings.concurrency,
          maxCpuThreads: batchSettings.maxCpuThreads,
          maxMemoryMb: batchSettings.maxMemoryMb,
          maxRetries: batchSettings.maxRetries,
        }),
      );
      setBatchId(newBatchId);
      setBatchState(state);
      setRequestedExperimentId(null);
    } catch (err) {
      notifications.show({
        title: t("ModelGame.Batch.Start.Error", "Could not start the batch"),
        message: err instanceof Error ? err.message : String(err),
        color: "red",
      });
    } finally {
      setIsStarting(false);
    }
  }

  async function launchConfiguredGame(
    config: GameConfig,
    playerSettings: GamePlayers,
    {
      randomColors = false,
      rated,
    }: {
      randomColors?: boolean;
      /**
       * A rematch keeps the type of the game it repeats. It cannot ask the setup again: until the
       * next render the board still shows the previous game, which would look like a custom position.
       */
      rated?: boolean;
    } = {},
  ) {
    setIsStarting(true);
    setPlayers(playerSettings);
    historySavedRef.current = false;
    discardGameResultRef.current = false;
    gameRatingRef.current = null;
    setGameGuidedLevel(
      !generatorMode &&
        !inTournament &&
        getSetupBotMatch(playerSettings.white, playerSettings.black)
        ? guidedLevel
        : "off",
    );
    const ratedMatch = generatorMode
      ? null
      : getSetupBotMatch(playerSettings.white, playerSettings.black);
    // A tournament decides once, when it is created, whether its games count for the rating.
    const wantsRated = inTournament
      ? headers.other?.[TOURNAMENT_HEADERS.rated] === "1"
      : ratedPreference;
    const canRate = rated ?? (wantsRated && ratedBlocker === null);
    if (ratedMatch && canRate && ratedMatch.player.timeControl) {
      const rhythm = rhythmOfClock(ratedMatch.player.timeControl);
      if (rhythm !== "bullet") {
        gameRatingRef.current = {
          rhythm,
          botRating: botRatingAt(getHumanBotProfile(ratedMatch.bot.profileId).elo, rhythm),
          model: botModelFor(ratedMatch.bot.engine)?.model,
        };
      }
    }
    if (!generatorMode) {
      setPlayRun({
        config: structuredClone(config),
        players: structuredClone(playerSettings),
        source: snapshotTreeState(store.getState()),
        randomColors,
        // As decided when the game started: taking back a move later does not change the rematch.
        rated: gameRatingRef.current !== null,
      });
    }
    setHumanHasMoved(false);
    if (endgamePositionId || basicMateId) {
      endgameStartedAtRef.current = Date.now();
      endgameAttemptRecordedRef.current = false;
    }

    const boardOrientation =
      playerSettings.black.type === "human" && isEngineControlled(playerSettings.white)
        ? "black"
        : "white";

    const newGameId = `${activeTab}-game`;
    setGameId(newGameId);

    try {
      const result = await commands.startGame(newGameId, config);
      const state = unwrap(result);

      if (generatorMode && activeTab) {
        const experimentId = `${activeTab}-single-${Date.now()}`;
        const experimentResult = await commands.startSingleModelGameExperiment(
          experimentId,
          activeTab,
          newGameId,
          config,
        );
        if (experimentResult.status === "ok") {
          singleExperimentIdRef.current = experimentId;
          singleExperimentFinalizedRef.current = false;
        } else {
          singleExperimentIdRef.current = null;
          notifications.show({
            title: t("ModelGame.Experiments.RecordError", "Could not record the experiment"),
            message: experimentResult.error,
            color: "red",
          });
        }
      }

      setWhiteTime(state.whiteTime !== null ? Number(state.whiteTime) : null);
      setBlackTime(state.blackTime !== null ? Number(state.blackTime) : null);

      setGameState("playing");

      setFen(state.initialFen);
      for (const move of mapBackendMoves(state.moves)) {
        const parsed = parseUci(move.uci);
        if (parsed) {
          appendMove({
            payload: parsed,
            clock: move.clock ?? undefined,
          });
        }
      }

      const now = new Date();
      const dateStr = now.toISOString().slice(0, 10).replace(/-/g, ".");
      const timeStr = now.toISOString().slice(11, 19);

      const whiteIsEngine = isEngineControlled(playerSettings.white);
      const blackIsEngine = isEngineControlled(playerSettings.black);
      const hasHumanBot =
        playerSettings.white.type === "humanBot" || playerSettings.black.type === "humanBot";
      let eventStr = "Casual Game";
      if (generatorMode) {
        eventStr = "Model Game";
      } else if (whiteIsEngine && blackIsEngine) {
        eventStr = hasHumanBot ? "Human Bot Match" : "Engine Match";
      } else if (whiteIsEngine || blackIsEngine) {
        eventStr = hasHumanBot ? "Player vs Human Bot" : "Player vs Engine";
      } else {
        eventStr = "Player Match";
      }

      const formatTimeControl = (settings: OpponentSettings): string => {
        if (!settings.timeControl) return "-";
        const seconds = settings.timeControl.seconds / 1000;
        const increment = (settings.timeControl.increment ?? 0) / 1000;
        return increment ? `${seconds}+${increment}` : `${seconds}`;
      };

      const whiteTimeControl = formatTimeControl(playerSettings.white);
      const blackTimeControl = formatTimeControl(playerSettings.black);
      const sameTimeControl = whiteTimeControl === blackTimeControl;
      const retainedOtherHeaders = Object.fromEntries(
        Object.entries(headers.other ?? {}).filter(
          ([key]) =>
            key !== "HumanBotConfigVersion" &&
            !key.startsWith("WhiteBot") &&
            !key.startsWith("BlackBot") &&
            !key.startsWith("WhiteTwin") &&
            !key.startsWith("BlackTwin"),
        ),
      );
      const humanBotHeaders: Record<string, string> = {};

      if (playerSettings.white.type === "humanBot" && playerSettings.white.twin) {
        humanBotHeaders.WhiteTwinOf = playerSettings.white.twin.name;
        const resolvedTwin = resolveTwin(playerSettings.white);
        if (resolvedTwin) {
          humanBotHeaders.WhiteTwinProfile = resolvedTwin.profile.key;
          humanBotHeaders.WhiteTwinModel = resolvedTwin.play.model;
        }
      } else if (playerSettings.white.type === "humanBot") {
        Object.assign(
          humanBotHeaders,
          buildHumanBotTraceHeaders(
            getHumanBotProfile(playerSettings.white.profileId),
            "White",
            generatorMode ? false : (playerSettings.white.humanTiming ?? true),
            ...botModelHeaderArgs(
              botModelFor(playerSettings.white.engine),
              playerSettings.white.engine,
            ),
          ),
        );
      }
      if (playerSettings.black.type === "humanBot" && playerSettings.black.twin) {
        humanBotHeaders.BlackTwinOf = playerSettings.black.twin.name;
        const resolvedTwin = resolveTwin(playerSettings.black);
        if (resolvedTwin) {
          humanBotHeaders.BlackTwinProfile = resolvedTwin.profile.key;
          humanBotHeaders.BlackTwinModel = resolvedTwin.play.model;
        }
      } else if (playerSettings.black.type === "humanBot") {
        Object.assign(
          humanBotHeaders,
          buildHumanBotTraceHeaders(
            getHumanBotProfile(playerSettings.black.profileId),
            "Black",
            generatorMode ? false : (playerSettings.black.humanTiming ?? true),
            ...botModelHeaderArgs(
              botModelFor(playerSettings.black.engine),
              playerSettings.black.engine,
            ),
          ),
        );
      }

      const newHeaders: Partial<GameHeaders> = {
        // A rematch starts from the finished game's headers: its result must not carry over.
        result: "*",
        white: state.whitePlayer,
        black: state.blackPlayer,
        white_elo:
          playerSettings.white.type === "humanBot"
            ? shownBotElo(playerSettings.white, playerSettings.black)
            : undefined,
        black_elo:
          playerSettings.black.type === "humanBot"
            ? shownBotElo(playerSettings.black, playerSettings.white)
            : undefined,
        event: inTournament ? headers.event : eventStr,
        site: "Onyx Chess Lab",
        date: dateStr,
        time: timeStr,
        time_control: undefined,
        orientation: boardOrientation,
        other: {
          ...retainedOtherHeaders,
          ...(generatorMode ? { ModelGameSchemaVersion: "1" } : {}),
          ...(generatorMode && playerSettings.white.type !== "human"
            ? { ModelGameWhiteSeed: String(playerSettings.white.seed ?? 1) }
            : {}),
          ...(generatorMode && playerSettings.black.type !== "human"
            ? { ModelGameBlackSeed: String(playerSettings.black.seed ?? 2) }
            : {}),
          ...(hasHumanBot ? { HumanBotConfigVersion: String(HUMAN_BOT_CONFIG_VERSION) } : {}),
          ...humanBotHeaders,
        },
      };

      if (sameTimeControl) {
        if (whiteTimeControl !== "-") {
          newHeaders.time_control = whiteTimeControl;
        }
      } else {
        newHeaders.white_time_control = whiteTimeControl;
        newHeaders.black_time_control = blackTimeControl;
      }

      if (playerSettings.white.type === "engine") {
        newHeaders.white_elo = playerSettings.white.engine?.elo ?? undefined;
      }

      if (playerSettings.black.type === "engine") {
        newHeaders.black_elo = playerSettings.black.engine?.elo ?? undefined;
      }

      setHeaders({
        ...headers,
        ...newHeaders,
        fen: state.initialFen,
      });

      setTabs((prev) =>
        prev.map((tab) =>
          tab.value === activeTab
            ? { ...tab, name: `${state.whitePlayer} vs. ${state.blackPlayer}` }
            : tab,
        ),
      );
    } catch (err) {
      console.error("Failed to start game:", err);
      setGameId(null);
      setGameState("settingUp");
      notifications.show({
        title: t("ModelGame.Start.Error", "Could not start the game"),
        message:
          err instanceof Error
            ? err.message
            : t(
                "ModelGame.Start.Error.Desc",
                "Check the engine configuration and its logs, then try again.",
              ),
        color: "red",
      });
    } finally {
      setIsStarting(false);
    }
  }

  const handleHumanMove = useCallback(
    async (uci: string) => {
      if (!gameId || gameState !== "playing") return;
      setHumanHasMoved(true);
      try {
        await commands.makeGameMove(gameId, uci);
        if (!isPlayerVsEngine && autoFlipBoard) {
          toggleOrientation();
        }
      } catch (err) {
        setHumanHasMoved(false);
        console.error("Failed to make move:", err);
      }
    },
    [autoFlipBoard, gameId, gameState, isPlayerVsEngine, toggleOrientation],
  );

  const pendingMovesRef = useRef<{ uci: string; clock: number | null }[] | null>(null);
  const pendingTimesRef = useRef<{
    white: number | null;
    black: number | null;
  } | null>(null);
  const throttleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const THROTTLE_MS = 150;

  const syncTreeWithMovesRef = useRef(syncTreeWithMoves);
  syncTreeWithMovesRef.current = syncTreeWithMoves;

  const applyPendingUpdates = useCallback(() => {
    if (pendingMovesRef.current) {
      syncTreeWithMovesRef.current(pendingMovesRef.current);
      pendingMovesRef.current = null;
    }
    if (pendingTimesRef.current) {
      setWhiteTime(pendingTimesRef.current.white);
      setBlackTime(pendingTimesRef.current.black);
      pendingTimesRef.current = null;
    }
    throttleTimerRef.current = null;

    setTimeout(() => {
      cgRef.current?.playPremove();
    }, 0);
  }, []);

  const scheduleUpdate = useCallback(() => {
    if (!throttleTimerRef.current) {
      throttleTimerRef.current = setTimeout(applyPendingUpdates, THROTTLE_MS);
    }
  }, [applyPendingUpdates]);

  const onTakeBack = useCallback(async () => {
    if (!gameId || gameState !== "playing") return;
    if (gameRatingRef.current) {
      gameRatingRef.current = null;
      notifications.show({
        title: t("HumanBots.Rated.NowFriendly", "The game is now friendly"),
        message: t(
          "HumanBots.Rated.NowFriendly.Desc",
          "Taking back a move makes a rated game friendly: it will not change your rating.",
        ),
      });
    }
    await commands.takeBackGameMove(gameId);
  }, [gameId, gameState, t]);

  useEffect(() => {
    if (gameState !== "playing" || !gameId) return;

    const currentGameId = gameId;

    const unlistenMove = events.gameMoveEvent.listen(({ payload }) => {
      if (payload.gameId !== currentGameId) return;

      pendingMovesRef.current = mapBackendMoves(payload.moves);
      pendingTimesRef.current = {
        white: payload.whiteTime !== null ? Number(payload.whiteTime) : null,
        black: payload.blackTime !== null ? Number(payload.blackTime) : null,
      };
      scheduleUpdate();
    });

    const unlistenClock = events.clockUpdateEvent.listen(({ payload }) => {
      if (payload.gameId !== currentGameId) return;
      setWhiteTime(payload.whiteTime !== null ? Number(payload.whiteTime) : null);
      setBlackTime(payload.blackTime !== null ? Number(payload.blackTime) : null);
    });

    const unlistenGameOver = events.gameOverEvent.listen(({ payload }) => {
      if (payload.gameId !== currentGameId) return;

      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      pendingMovesRef.current = null;
      pendingTimesRef.current = null;

      syncTreeWithMovesRef.current(mapBackendMoves(payload.moves));

      if (discardGameResultRef.current) {
        setGameState("gameOver");
        setResult("*");
        return;
      }

      const outcome = gameResultToOutcome(payload.result);
      const recordedAt = new Date().toISOString();
      const completedEndgameId = store.getState().headers.other?.ChessLabEndgamePositionId;
      const completedStudentColor = store.getState().headers.other?.ChessLabEndgameStudentColor as
        | "white"
        | "black"
        | undefined;
      const completedBasicMate = store.getState().headers.other?.ChessLabEndgameBasicMate as
        | BasicMateId
        | undefined;
      if (completedBasicMate && completedStudentColor && !endgameAttemptRecordedRef.current) {
        endgameAttemptRecordedRef.current = true;
        const mated =
          (completedStudentColor === "white" && outcome === "1-0") ||
          (completedStudentColor === "black" && outcome === "0-1");
        const timeMs = Date.now() - endgameStartedAtRef.current;
        setBasicMateTimeMs(timeMs);
        setTrainingAreas((previous) => ({
          ...previous,
          endgames: recordBasicMateAttempt(previous.endgames, completedBasicMate, {
            success: mated,
            timeMs,
          }),
        }));
      }
      if (completedEndgameId && completedStudentColor && !endgameAttemptRecordedRef.current) {
        endgameAttemptRecordedRef.current = true;
        setTrainingAreas((previous) => {
          const position = previous.endgames.positions[completedEndgameId];
          if (!position) return previous;
          return {
            ...previous,
            endgames: recordEndgameAttempt(previous.endgames, completedEndgameId, {
              outcome,
              success: isEndgameObjectiveMet(position.objective, outcome, completedStudentColor),
              timeMs: Date.now() - endgameStartedAtRef.current,
            }),
          };
        });
      }
      const measurement = buildHumanBotGameMeasurement({
        gameId: payload.gameId,
        recordedAt,
        result: outcome,
        moves: payload.moves as GameMove[],
        players: {
          white: toMeasurementPlayer(
            players.white,
            generatorMode ? false : undefined,
            players.white.type === "humanBot" ? botModelForRef.current(players.white.engine) : null,
          ),
          black: toMeasurementPlayer(
            players.black,
            generatorMode ? false : undefined,
            players.black.type === "humanBot" ? botModelForRef.current(players.black.engine) : null,
          ),
        },
      });

      let finalHeaders: GameHeaders = {
        ...store.getState().headers,
        result: outcome,
      };
      if (measurement.bots.length > 0) {
        setMeasurements((previous) => [...previous, measurement].slice(-1000));
        finalHeaders = {
          ...finalHeaders,
          other: {
            ...finalHeaders.other,
            ...buildHumanBotMeasurementHeaders(measurement),
          },
        };
      }
      setHeaders(finalHeaders);

      // A tournament game against a twin stays out of the bot history and databases, but its
      // result counts in the tournament.
      const twinTournamentId = finalHeaders.other?.[TOURNAMENT_HEADERS.id];
      const twinTournamentGameId = finalHeaders.other?.[TOURNAMENT_HEADERS.game];
      const againstTwin =
        (players.white.type === "humanBot" && players.white.twin) ||
        (players.black.type === "humanBot" && players.black.twin);
      if (
        againstTwin &&
        twinTournamentId &&
        twinTournamentGameId &&
        outcome !== "*" &&
        !historySavedRef.current
      ) {
        historySavedRef.current = true;
        const twinPgn = getPGN(store.getState().root, {
          headers: finalHeaders,
          comments: false,
          extraMarkups: false,
          glyphs: false,
          variations: false,
        });
        void updateTournaments((state) => ({
          ...state,
          tournaments: state.tournaments.map((tournament) =>
            tournament.id === twinTournamentId
              ? recordUserGame(tournament, twinTournamentGameId, outcome, twinPgn, recordedAt)
              : tournament,
          ),
        })).catch((error) =>
          notifications.show({
            title: ratingContextRef.current.t(
              "Tournaments.SaveError",
              "Could not save the result in the tournament",
            ),
            message: error instanceof Error ? error.message : String(error),
            color: "red",
          }),
        );
      }

      const historyMatch = getHumanBotHistoryMatch(players);
      if (historyMatch && !historySavedRef.current) {
        historySavedRef.current = true;
        const profile = getHumanBotProfile(historyMatch.bot.profileId);
        const pgn = getPGN(store.getState().root, {
          headers: finalHeaders,
          comments: true,
          extraMarkups: true,
          glyphs: true,
          variations: true,
        });
        const timeControl =
          (historyMatch.playerColor === "white"
            ? finalHeaders.white_time_control
            : finalHeaders.black_time_control) ??
          finalHeaders.time_control ??
          null;
        const rating = gameRatingRef.current;
        gameRatingRef.current = null;
        // As on Lichess, a game left before both sides made two moves does not count.
        const ratedOutcome = rating && outcome !== "*" && payload.moves.length >= 4 ? rating : null;
        const score =
          outcome === "1/2-1/2"
            ? 0.5
            : (outcome === "1-0") === (historyMatch.playerColor === "white")
              ? 1
              : 0;
        const {
          botRatings: currentRatings,
          sessions: currentSessions,
          t,
        } = ratingContextRef.current;
        const ratingResult = ratedOutcome
          ? applyRatedGame(currentRatings ?? EMPTY_BOT_RATINGS, {
              gameId: `${payload.gameId}-${recordedAt}`,
              recordedAt,
              rhythm: ratedOutcome.rhythm,
              profileId: profile.id,
              botRating: ratedOutcome.botRating,
              score,
              ...(ratedOutcome.model ? { model: ratedOutcome.model } : {}),
            })
          : null;
        if (ratingResult?.event) {
          const event = ratingResult.event;
          setBotRatings(ratingResult.state);
          const change = event.after - event.before;
          notifications.show({
            title: t("HumanBots.Rated.Changed", "Rating {{rating}} ({{change}})", {
              rating: formatPlayerRating(ratingResult.state.ratings[event.rhythm]),
              change: change >= 0 ? `+${change}` : `${change}`,
            }),
            message: t(
              "HumanBots.Rated.Changed.Desc",
              "Your rating against the bots at this rhythm.",
            ),
            color: change >= 0 ? "teal" : "orange",
          });
        }
        // In the bot game databases the player has the name of their card, so the games join it.
        const cardName =
          accountPlayerNames(currentSessions)[0] ?? historyMatch.player.name ?? "Player";
        const playerElo = ratingResult?.event?.before ?? null;
        const playerClock = historyMatch.player.timeControl;
        const botElo =
          ratedOutcome?.botRating ??
          botRatingAt(profile.elo, playerClock ? rhythmOfClock(playerClock) : "blitz");
        const finishedTournamentId = finalHeaders.other?.[TOURNAMENT_HEADERS.id];
        const finishedTournamentGameId = finalHeaders.other?.[TOURNAMENT_HEADERS.game];
        const databaseHeaders: GameHeaders = {
          ...finalHeaders,
          event: finishedTournamentId
            ? finalHeaders.event
            : ratingResult?.event
              ? "Onyx rated game"
              : "Onyx friendly game",
          white: historyMatch.playerColor === "white" ? cardName : profile.name,
          black: historyMatch.playerColor === "black" ? cardName : profile.name,
          white_elo: historyMatch.playerColor === "white" ? playerElo : botElo,
          black_elo: historyMatch.playerColor === "black" ? playerElo : botElo,
        };
        const databasePgn = getPGN(store.getState().root, {
          headers: databaseHeaders,
          comments: false,
          extraMarkups: false,
          glyphs: false,
          variations: false,
        });
        if (finishedTournamentId && finishedTournamentGameId && outcome !== "*") {
          void updateTournaments((state) => ({
            ...state,
            tournaments: state.tournaments.map((tournament) =>
              tournament.id === finishedTournamentId
                ? recordUserGame(
                    tournament,
                    finishedTournamentGameId,
                    outcome,
                    databasePgn,
                    recordedAt,
                  )
                : tournament,
            ),
          })).catch((error) =>
            notifications.show({
              title: t("Tournaments.SaveError", "Could not save the result in the tournament"),
              message: error instanceof Error ? error.message : String(error),
              color: "red",
            }),
          );
        }
        saveBotGame(databasePgn, Boolean(ratingResult?.event), payload.gameId).catch((error) =>
          notifications.show({
            title: t("HumanBots.Database.SaveError", "Could not save the game in its database"),
            message: error instanceof Error ? error.message : String(error),
            color: "red",
          }),
        );
        const historyGame = buildHumanBotHistoryGame({
          id: `${payload.gameId}-${recordedAt}`,
          backendGameId: payload.gameId,
          recordedAt,
          profileId: profile.id,
          profileName: profile.name,
          botElo: profile.elo,
          botColor: historyMatch.botColor,
          playerName: historyMatch.player.name ?? "Player",
          result: outcome,
          timeControl,
          plies: payload.moves.length,
          pgn,
        });
        if (ratingResult?.event) {
          historyGame.rated = true;
          historyGame.rhythm = ratingResult.event.rhythm;
          historyGame.ratingBefore = ratingResult.event.before;
          historyGame.ratingAfter = ratingResult.event.after;
        } else {
          historyGame.rated = false;
          const clock =
            historyMatch.playerColor === "white"
              ? players.white.timeControl
              : players.black.timeControl;
          historyGame.rhythm = clock ? rhythmOfClock(clock) : null;
        }
        setHistory(async (previous) => {
          const current = (await previous) ?? EMPTY_HUMAN_BOT_HISTORY;
          return {
            ...current,
            games: [historyGame, ...current.games],
          };
        });
      }

      setGameState("gameOver");
      setResult(outcome);
      if (!generatorMode) announceGameEndRef.current(payload.result);
    });

    return () => {
      if (throttleTimerRef.current) {
        clearTimeout(throttleTimerRef.current);
        throttleTimerRef.current = null;
      }
      unlistenMove.then((f) => f());
      unlistenClock.then((f) => f());
      unlistenGameOver.then((f) => f());
    };
  }, [
    generatorMode,
    gameId,
    gameState,
    scheduleUpdate,
    players,
    setGameState,
    setHeaders,
    setBotRatings,
    setHistory,
    setMeasurements,
    setResult,
    setTrainingAreas,
    store,
  ]);

  useEffect(() => {
    if (gameState === "playing" && gameId) {
      commands.getGameState(gameId).then((result) => {
        if (result.status === "ok") {
          const state = result.data;

          syncTreeWithMovesRef.current(mapBackendMoves(state.moves));

          setWhiteTime(state.whiteTime !== null ? Number(state.whiteTime) : null);
          setBlackTime(state.blackTime !== null ? Number(state.blackTime) : null);

          if (state.status !== "playing") {
            setGameState("gameOver");
            if (typeof state.status === "object" && "finished" in state.status) {
              setResult(gameResultToOutcome(state.status.finished.result));
            }
            const experimentId = singleExperimentIdRef.current;
            if (generatorMode && experimentId && !singleExperimentFinalizedRef.current) {
              singleExperimentFinalizedRef.current = true;
              commands
                .finalizeSingleModelGameExperiment(experimentId, gameId, false)
                .then((result) => {
                  if (result.status === "error") {
                    singleExperimentFinalizedRef.current = false;
                    notifications.show({
                      title: t(
                        "ModelGame.Experiments.RecordError",
                        "Could not record the experiment",
                      ),
                      message: result.error,
                      color: "red",
                    });
                  }
                });
            }
          }
        }
      });
    }
  }, [gameId, gameState, generatorMode, setGameState, setResult, t]);

  const movable = useMemo(() => {
    if (players.white.type === "human" && players.black.type === "human") {
      return "turn";
    }
    if (players.white.type === "human") {
      return "white";
    }
    if (players.black.type === "human") {
      return "black";
    }
    return "none";
  }, [players]);

  const [sameTimeControl, setSameTimeControl] = useAtom(gameSameTimeControlAtom);

  const onePlayerIsEngine = isPlayerVsEngine;
  const isEngineVsEngine = whiteIsEngineControlled && blackIsEngineControlled;
  const setupIsValid =
    hasConfiguredPlayer(player1Settings) &&
    hasConfiguredPlayer(player2Settings) &&
    (!generatorMode ||
      (isEngineControlled(player1Settings) && isEngineControlled(player2Settings)));

  const startGameRef = useRef(startGame);
  startGameRef.current = startGame;
  useEffect(() => {
    const shouldStartEndgame =
      !generatorMode &&
      ((headers.other?.ChessLabTrainingArea === "endgames" &&
        headers.other?.ChessLabEndgameAutoStart === "1") ||
        (inTournament && headers.other?.[TOURNAMENT_HEADERS.autoStart] === "1"));
    if (
      !shouldStartEndgame ||
      gameState !== "settingUp" ||
      !setupIsValid ||
      isStarting ||
      endgameAutoStartAttemptedRef.current
    ) {
      return;
    }
    endgameAutoStartAttemptedRef.current = true;
    if (inTournament && tournamentId && tournamentGameId) {
      // A game already decided (for example, a tab restored after a restart) is not replayed.
      void findTournamentGame(tournamentId, tournamentGameId).then((game) => {
        if (game?.mode === "pending") void startGameRef.current();
      });
      return;
    }
    void startGameRef.current();
  }, [
    gameState,
    generatorMode,
    headers.other,
    inTournament,
    isStarting,
    setupIsValid,
    tournamentGameId,
    tournamentId,
  ]);

  function getResignationLosingColor(): "white" | "black" {
    if (isPlayerVsEngine) {
      return players.white.type === "human" ? "white" : "black";
    }
    return pos?.turn === "white" ? "white" : "black";
  }

  async function handleAbort() {
    if (!gameId) return;
    setIsAborting(true);
    discardGameResultRef.current = true;
    try {
      const experimentId = singleExperimentIdRef.current;
      if (generatorMode && experimentId && !singleExperimentFinalizedRef.current) {
        singleExperimentFinalizedRef.current = true;
        const recordResult = await commands.finalizeSingleModelGameExperiment(
          experimentId,
          gameId,
          true,
        );
        if (recordResult.status === "error") {
          singleExperimentFinalizedRef.current = false;
          notifications.show({
            title: t("ModelGame.Experiments.RecordError", "Could not record the experiment"),
            message: recordResult.error,
            color: "red",
          });
        }
      }
      unwrap(await commands.abortGame(gameId));
      setGameState("gameOver");
      setResult("*");
    } catch (err) {
      discardGameResultRef.current = false;
      notifications.show({
        title: t("ModelGame.Abort.Error", "Could not abort the game"),
        message: err instanceof Error ? err.message : String(err),
        color: "red",
      });
    } finally {
      setIsAborting(false);
    }
  }

  async function updateBatchState(
    action: (
      batchId: string,
    ) => Promise<{ status: "ok"; data: ModelGameBatchState } | { status: "error"; error: string }>,
  ) {
    if (!batchId) return;
    setBatchActionBusy(true);
    try {
      setBatchState(unwrap(await action(batchId)));
    } catch (err) {
      notifications.show({
        title: t("ModelGame.Batch.Action.Error", "Could not update the batch"),
        message: err instanceof Error ? err.message : String(err),
        color: "red",
      });
    } finally {
      setBatchActionBusy(false);
    }
  }

  function handlePauseBatch() {
    return updateBatchState(commands.pauseModelGameBatch);
  }

  function handleResumeBatch() {
    return updateBatchState(commands.resumeModelGameBatch);
  }

  function handleCancelBatch() {
    return updateBatchState(commands.cancelModelGameBatch);
  }

  async function handleEditBatch() {
    if (batchId) {
      await commands.dismissModelGameBatch(batchId);
    }
    setBatchId(null);
    setBatchState(null);
    setRequestedExperimentId(null);
  }

  async function handleAnalyzeBatchGame(index: number) {
    if (!batchId) return;
    try {
      const artifact = unwrap(await commands.readModelGameExperimentGame(batchId, index));
      const result = batchState?.results.find((candidate) => candidate.index === index);
      await createTab({
        tab: {
          name: result
            ? `${result.whitePlayer} - ${result.blackPlayer}`
            : t("ModelGame.Experiments.Game", "Model game"),
          type: "analysis",
        },
        setTabs,
        setActiveTab,
        pgn: artifact.pgn,
      });
    } catch (error) {
      notifications.show({
        title: t("ModelGame.Experiments.OpenGameError", "Could not open the saved game"),
        message: error instanceof Error ? error.message : String(error),
        color: "red",
      });
    }
  }

  async function handleResign() {
    if (!gameId) return;
    const losingColor = getResignationLosingColor();
    await commands.resignGame(gameId, losingColor);
  }

  async function handleNewGame() {
    discardGameResultRef.current = false;
    setHumanHasMoved(false);
    setGameId(null);
    setGameState("settingUp");
    setWhiteTime(null);
    setBlackTime(null);
    resetTree();
  }

  async function handleRematch() {
    const run = playRun;
    if (!run || isStarting) return;
    setTreeState(structuredClone(run.source));
    setResult("*");
    setWhiteTime(null);
    setBlackTime(null);
    setHumanHasMoved(false);
    setGameId(null);
    const config = structuredClone(run.config);
    const players = structuredClone(run.players);
    if (!run.randomColors) {
      await launchConfiguredGame(config, players, { rated: run.rated ?? false });
      return;
    }
    // Colors were drawn at random: the rematch swaps them, as over the board.
    await launchConfiguredGame(
      {
        ...config,
        white: config.black,
        black: config.white,
        whiteTimeControl: config.blackTimeControl,
        blackTimeControl: config.whiteTimeControl,
      },
      { white: players.black, black: players.white },
      { randomColors: true, rated: run.rated ?? false },
    );
  }

  function prepareEndgamePosition(position: EndgamePosition) {
    const [chessPosition] = positionFromFen(position.fen);
    if (!chessPosition) return;
    const ownerSet = Object.values(trainingAreas.endgames.sets).find((set) =>
      set.positionIds.includes(position.id),
    );
    const nextTree = defaultTree(position.fen);
    nextTree.headers = {
      ...nextTree.headers,
      event: position.title,
      fen: position.fen,
      other: {
        ChessLabTrainingArea: "endgames",
        ChessLabEndgamePositionId: position.id,
        ChessLabEndgameSetId: ownerSet?.id ?? "",
        ChessLabEndgameObjective: position.objective,
        ChessLabEndgameStudentColor: position.studentColor,
        ChessLabEndgameAutoStart: "1",
      },
    };
    setInputColor(position.studentColor);
    setTreeState(nextTree);
    setTabs((previous) =>
      previous.map((tab) =>
        tab.value === activeTab ? { ...tab, name: position.title, type: "play" } : tab,
      ),
    );
    setGameId(null);
    setGameState("settingUp");
    setWhiteTime(null);
    setBlackTime(null);
    setResult("*");
    endgameAutoStartAttemptedRef.current = false;
    endgameAttemptRecordedRef.current = false;
  }

  function handleNextBasicMate() {
    if (!basicMateId) return;
    const fen = generateBasicMate(basicMateId);
    const nextTree = defaultTree(fen);
    nextTree.headers = { ...headers, fen, result: "*" };
    setTreeState(nextTree);
    setGameId(null);
    setGameState("settingUp");
    setWhiteTime(null);
    setBlackTime(null);
    setResult("*");
    setBasicMateTimeMs(null);
    endgameAutoStartAttemptedRef.current = false;
    endgameAttemptRecordedRef.current = false;
  }

  /** Starts again from an earlier position of the finished game, keeping the moves before it. */
  function handleRetryEndgameFrom(ply: number) {
    const moves = getTreeMoves().slice(0, ply);
    syncTreeWithMoves(moves.map((uci) => ({ uci, clock: null })));
    setGameId(null);
    setGameState("settingUp");
    setWhiteTime(null);
    setBlackTime(null);
    setResult("*");
    endgameAutoStartAttemptedRef.current = false;
    endgameAttemptRecordedRef.current = false;
  }

  function handleRepeatEndgame() {
    if (endgamePosition) prepareEndgamePosition(endgamePosition);
  }

  async function handleReturnToEndgames() {
    if (gameState === "playing" && gameId) {
      setIsAborting(true);
      endgameAttemptRecordedRef.current = true;
      try {
        unwrap(await commands.abortGame(gameId));
        setGameState("gameOver");
        setResult("*");
        setGameId(null);
      } catch (error) {
        endgameAttemptRecordedRef.current = false;
        notifications.show({
          title: "No se pudo cerrar la partida",
          message:
            error instanceof Error
              ? error.message
              : "La partida sigue activa. Intenta volver nuevamente.",
          color: "red",
        });
        return;
      } finally {
        setIsAborting(false);
      }
    }
    await navigate({ to: "/training/endgames" });
  }

  function handleNextEndgame() {
    if (!endgamePosition) return;
    const currentSet = headers.other?.ChessLabEndgameSetId
      ? trainingAreas.endgames.sets[headers.other.ChessLabEndgameSetId]
      : undefined;
    const sourceSets =
      currentSet?.origin === "user"
        ? [currentSet]
        : Object.values(trainingAreas.endgames.sets).filter((set) => set.origin === "bundled");
    const queue = sourceSets.flatMap((set) =>
      set.positionIds.flatMap((positionId) => {
        const position = trainingAreas.endgames.positions[positionId];
        return position?.theme === endgamePosition.theme || currentSet?.origin === "user"
          ? position
            ? [position]
            : []
          : [];
      }),
    );
    const currentIndex = queue.findIndex((position) => position.id === endgamePosition.id);
    const next = queue[(currentIndex + 1) % Math.max(1, queue.length)];
    if (next) prepareEndgamePosition(next);
  }

  function restoreModelGameSource(run: ModelGameRun) {
    setTreeState(snapshotTreeState(run.source));
    setWhiteTime(null);
    setBlackTime(null);
    setResult("*");
  }

  async function handleRepeatModelGame() {
    const run = modelGameRunRef.current;
    if (!run) return;
    restoreModelGameSource(run);
    await launchConfiguredGame(structuredClone(run.config), structuredClone(run.players));
  }

  async function handleEditModelGame() {
    const run = modelGameRunRef.current;
    if (gameId) await commands.abortGame(gameId);
    if (run) restoreModelGameSource(run);
    setGameId(null);
    setGameState("settingUp");
  }

  async function handleSelectOpeningBook() {
    const selected = await open({
      multiple: false,
      filters: [
        {
          name: "Opening Book",
          extensions: ["pgn", "epd", "bin", "zip"],
        },
      ],
    });

    if (typeof selected === "string") {
      setOpeningBookPath(selected);
    }
  }

  async function exportGameManifest() {
    if (!gameId) return;
    const result = await commands.getGameManifest(gameId);
    if (result.status === "error") return;

    const file = await save({
      defaultPath: "chess-lab-game-manifest.json",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!file) return;

    await writeTextFile(file, serializeGameManifest(result.data));
  }

  async function exportModelGameArtifacts() {
    if (!gameId) return;
    const manifestResult = await commands.getGameManifest(gameId);
    if (manifestResult.status === "error") {
      notifications.show({
        title: t("ModelGame.Export.Error", "Could not export the model game"),
        message: t(
          "ModelGame.Export.Error.Desc",
          "Aborted games are not retained yet. Complete the game before exporting it.",
        ),
        color: "red",
      });
      return;
    }

    const selectedPath = await save({
      defaultPath: "chess-lab-model-game.pgn",
      filters: [{ name: "PGN", extensions: ["pgn"] }],
    });
    if (!selectedPath) return;

    const paths = getModelGameArtifactPaths(selectedPath);
    const artifacts = serializeModelGameArtifacts(
      getPGN(root, {
        headers,
        comments: true,
        extraMarkups: true,
        glyphs: true,
        variations: false,
      }),
      manifestResult.data,
    );
    await writeTextFile(paths.pgnPath, artifacts.pgn);
    await writeTextFile(paths.manifestPath, artifacts.manifest);
    notifications.show({
      title: t("ModelGame.Export.Success", "Model game exported"),
      message: t(
        "ModelGame.Export.Success.Desc",
        "The PGN and its reproducibility manifest were saved together.",
      ),
      color: "green",
    });
  }

  // A human against a catalog bot gets its own setup panel; the manual one stays one click away.
  const botSetupActive = !generatorMode && setupBotMatch !== null && !manualSetup;
  const botIsPlayer1 = setupBotMatch?.bot === player1Settings;
  const invertColor = (color: UserColor): UserColor =>
    color === "white" ? "black" : color === "black" ? "white" : "random";
  const setBotClock = (clock: OpponentSettings["timeControl"]) => {
    setPlayer1Settings((previous) => ({ ...previous, timeControl: clock }));
    setPlayer2Settings((previous) => ({ ...previous, timeControl: clock }));
    setSameTimeControl(true);
  };
  const ratedSelector = (
    <RatedGameSelector
      rated={ratedPreference}
      onChange={setRatedPreference}
      blocker={ratedBlocker}
      rhythm={setupRhythm}
      playerRating={setupRhythm ? (botRatings ?? EMPTY_BOT_RATINGS).ratings[setupRhythm] : null}
      botName={setupBotProfile?.name ?? ""}
      botRating={
        setupBotProfile && setupRhythm ? botRatingAt(setupBotProfile.elo, setupRhythm) : null
      }
      showTitle={!botSetupActive}
    />
  );
  const openingBookControls = (
    <>
      <Checkbox
        label={t("Board.Opponent.EnableOpeningBook")}
        checked={openingBookEnabled}
        onChange={(e) => setOpeningBookEnabled(e.currentTarget.checked)}
      />

      {openingBookEnabled && (
        <>
          <FileInput
            label="Opening book (.pgn/.epd/.bin/.zip)"
            description={t("Import.PGN.ClickToSelect")}
            filename={openingBookPath}
            onClick={handleSelectOpeningBook}
          />
          {openingBookPath?.includes(".bin") && (
            <NumberInput
              label="Polyglot max plies"
              description="Maximum number of plies from the starting position that the opening book will be used for."
              min={1}
              value={openingBookMaxPly}
              onChange={(value) => {
                if (typeof value === "number" && Number.isFinite(value)) {
                  setOpeningBookMaxPly(Math.max(1, Math.trunc(value)));
                }
              }}
            />
          )}
        </>
      )}
    </>
  );

  return (
    <>
      <Portal target="#left" style={{ height: "100%" }}>
        <Board
          editingMode={gameState === "settingUp" && editingMode}
          viewOnly={gameState !== "playing" && !editingMode}
          disableVariations
          boardRef={boardRef}
          movable={gameState === "settingUp" && editingMode ? "none" : movable}
          whiteTime={gameState === "playing" ? (whiteTime ?? undefined) : undefined}
          blackTime={gameState === "playing" ? (blackTime ?? undefined) : undefined}
          onMove={handleHumanMove}
          selectedPiece={selectedPiece}
          cgRef={cgRef}
          enablePremoves={isPlayerVsEngine && gameState === "playing"}
          overlayShapes={boardShapes}
        />
      </Portal>
      <PanelHeader zone="tools">
        <PanelTitle>{generatorMode ? t("ModelGame.Title") : t("Panels.Game", "Game")}</PanelTitle>
      </PanelHeader>
      <Portal target="#panel-tools">
        <Paper withBorder shadow="sm" p="md" h="100%">
          {logsOpened ? (
            <EngineLogsView
              logs={engineLogs}
              onRefresh={fetchEngineLogs}
              additionalControls={
                <>
                  {whiteIsEngineControlled && blackIsEngineControlled ? (
                    <SegmentedControl
                      value={logsColor}
                      onChange={(value) => setLogsColor(value as "white" | "black")}
                      data={[
                        { value: "white", label: "White" },
                        { value: "black", label: "Black" },
                      ]}
                    />
                  ) : (
                    <div />
                  )}
                  <ActionIcon flex={0} onClick={() => toggleLogsOpened()}>
                    <IconX size="1.2rem" />
                  </ActionIcon>
                </>
              }
            />
          ) : generatorMode && batchId && !batchState ? (
            <Stack h="100%" align="center" justify="center">
              <Loader />
              <Text size="sm" c="dimmed">
                {t("ModelGame.Batch.Loading", "Loading batch state...")}
              </Text>
            </Stack>
          ) : batchState ? (
            <ModelGameBatchProgress
              state={batchState}
              busy={batchActionBusy}
              onPause={handlePauseBatch}
              onResume={handleResumeBatch}
              onCancel={handleCancelBatch}
              onEdit={handleEditBatch}
              onOpenExperiment={() => {
                if (batchId) setRequestedExperimentId(batchId);
              }}
              onAnalyze={handleAnalyzeBatchGame}
            />
          ) : (
            <>
              {gameState === "settingUp" && inTournament && tournamentId && tournamentGameId && (
                <TournamentGamePanel
                  tournamentId={tournamentId}
                  gameId={tournamentGameId}
                  phase="setup"
                  starting={isStarting}
                  canStart={setupIsValid && error === null}
                  onStart={() => void startGame()}
                />
              )}
              {gameState === "settingUp" && !inTournament && (
                <Stack h="100%" gap={0}>
                  <ScrollArea style={{ flex: 1 }} offsetScrollbars>
                    <Stack>
                      {generatorMode && (
                        <Paper withBorder p="sm">
                          <Stack gap="xs">
                            <Group justify="space-between" align="flex-start" wrap="nowrap">
                              <div>
                                <Text fw={600}>
                                  {t("ModelGame.InitialPosition", "Initial position")}
                                </Text>
                                <Text size="xs" c="dimmed">
                                  {getTreeMoves().length > 0
                                    ? t("ModelGame.InitialPosition.History", {
                                        defaultValue:
                                          "Starts after {{moves}} plies from the source PGN.",
                                        moves: getTreeMoves().length,
                                      })
                                    : t(
                                        "ModelGame.InitialPosition.Fen",
                                        "Starts directly from the FEN shown below.",
                                      )}
                                </Text>
                              </div>
                              <Button
                                variant="light"
                                size="xs"
                                leftSection={<IconEdit size="1rem" />}
                                onClick={() => toggleEditingMode(true)}
                              >
                                {t("ModelGame.InitialPosition.Edit", "Edit board / FEN")}
                              </Button>
                            </Group>
                            <Text size="xs" ff="monospace" truncate title={getStartFen()}>
                              {getStartFen()}
                            </Text>
                          </Stack>
                        </Paper>
                      )}
                      {generatorMode && (
                        <ModelGameBatchSetup
                          settings={batchSettings}
                          setSettings={setBatchSettings}
                        />
                      )}
                      {generatorMode && (
                        <Button
                          variant="light"
                          leftSection={<IconTrophy size="1rem" />}
                          onClick={() => toggleBotLeagueOpened(true)}
                        >
                          {t("BotLeague.OpenFromGenerator", "Torneos de bots")}
                        </Button>
                      )}
                      {generatorMode && <ModelGameExperimentHistory />}
                      {botSetupActive && setupBotMatch && (
                        <BotGameSetup
                          bot={setupBotMatch.bot}
                          setBot={botIsPlayer1 ? setPlayer1Settings : setPlayer2Settings}
                          player={setupBotMatch.player}
                          setPlayer={botIsPlayer1 ? setPlayer2Settings : setPlayer1Settings}
                          userColor={botIsPlayer1 ? invertColor(inputColor) : inputColor}
                          setUserColor={(color) =>
                            setInputColor(botIsPlayer1 ? invertColor(color) : color)
                          }
                          setClock={setBotClock}
                          guidedLevel={guidedLevel}
                          setGuidedLevel={setGuidedLevel}
                          ratedSelector={ratedSelector}
                          advanced={openingBookControls}
                          humanTimingEnabled={!generatorMode}
                          onManualSetup={() => setManualSetup(true)}
                        />
                      )}
                      {!generatorMode && setupBotMatch && manualSetup && (
                        <Button size="xs" variant="subtle" onClick={() => setManualSetup(false)}>
                          {t("HumanBots.Setup.BackToBot", "Back to the bot setup")}
                        </Button>
                      )}
                      {!botSetupActive && (
                        <>
                          <Group>
                            <Text flex={1} ta="center" fz="lg" fw="bold">
                              {generatorMode
                                ? t("Fen.White", "White")
                                : match(inputColor)
                                    .with("white", () => "White")
                                    .with("random", () => "Random")
                                    .with("black", () => "Black")
                                    .exhaustive()}
                            </Text>
                            {generatorMode ? (
                              <Tooltip label={t("ModelGame.SwapColors", "Cambiar colores")}>
                                <ActionIcon
                                  aria-label={t("ModelGame.SwapColors", "Cambiar colores")}
                                  onClick={swapModelGameColors}
                                >
                                  <IconArrowsExchange />
                                </ActionIcon>
                              </Tooltip>
                            ) : (
                              <Tooltip label={t("Board.Game.CycleColor", "Cambiar color")}>
                                <ActionIcon
                                  aria-label={t("Board.Game.CycleColor", "Cambiar color")}
                                  onClick={cycleColor}
                                >
                                  <IconArrowsExchange />
                                </ActionIcon>
                              </Tooltip>
                            )}
                            <Text flex={1} ta="center" fz="lg" fw="bold">
                              {generatorMode
                                ? t("Fen.Black", "Black")
                                : match(inputColor)
                                    .with("white", () => "Black")
                                    .with("random", () => "Random")
                                    .with("black", () => "White")
                                    .exhaustive()}
                            </Text>
                          </Group>
                          <Box flex={1}>
                            <Group style={{ alignItems: "start" }}>
                              <OpponentForm
                                sameTimeControl={sameTimeControl}
                                opponent={player1Settings}
                                setOpponent={setPlayer1Settings}
                                setOtherOpponent={setPlayer2Settings}
                                allowedTypes={generatorMode ? ["engine", "humanBot"] : undefined}
                                showSeed={generatorMode}
                                humanTimingEnabled={!generatorMode}
                              />
                              <Divider orientation="vertical" />
                              <OpponentForm
                                sameTimeControl={sameTimeControl}
                                opponent={player2Settings}
                                setOpponent={setPlayer2Settings}
                                setOtherOpponent={setPlayer1Settings}
                                allowedTypes={generatorMode ? ["engine", "humanBot"] : undefined}
                                showSeed={generatorMode}
                                humanTimingEnabled={!generatorMode}
                              />
                            </Group>
                          </Box>
                        </>
                      )}

                      <Paper withBorder p="sm">
                        <Stack>
                          {!botSetupActive && (
                            <>
                              <Checkbox
                                label={t("Board.Opponent.SameTimeControl")}
                                checked={sameTimeControl}
                                onChange={(e) => {
                                  const checked = e.target.checked;
                                  setSameTimeControl(checked);
                                  if (checked) {
                                    setPlayer2Settings((prev) => ({
                                      ...prev,
                                      timeControl: player1Settings.timeControl,
                                      timeUnit: player1Settings.timeUnit,
                                      incrementUnit: player1Settings.incrementUnit,
                                    }));
                                  }
                                }}
                              />

                              <Divider variant="dashed" />
                            </>
                          )}

                          {!botSetupActive && openingBookControls}

                          {!generatorMode && setupBotMatch && !botSetupActive && (
                            <>
                              <Divider variant="dashed" />
                              {ratedSelector}
                            </>
                          )}
                          {!generatorMode && (
                            <>
                              {!botSetupActive && <Divider variant="dashed" />}
                              <HumanBotHistoryPanel />

                              <Divider variant="dashed" />
                              <HumanBotMeasurementsPanel />
                            </>
                          )}
                        </Stack>
                      </Paper>
                    </Stack>
                  </ScrollArea>

                  <Divider pb="sm" />
                  <Group grow>
                    {trainingReturn && !generatorMode && (
                      <Button
                        variant="subtle"
                        leftSection={<IconArrowLeft size="1rem" />}
                        onClick={() => void navigate({ to: trainingReturn.to })}
                      >
                        {trainingReturn.label}
                      </Button>
                    )}
                    <Button
                      onClick={startGame}
                      variant="light"
                      loading={isStarting}
                      disabled={error !== null || !setupIsValid || isStarting}
                    >
                      {generatorMode
                        ? batchSettings.enabled
                          ? t("ModelGame.Batch.Generate", "Generate batch")
                          : t("ModelGame.Generate", "Generate model game")
                        : t("Board.Opponent.StartGame")}
                    </Button>
                  </Group>
                </Stack>
              )}
              {(gameState === "playing" || gameState === "gameOver") &&
                (gameState === "gameOver" && basicMateId ? (
                  <BasicMateResult
                    success={
                      (endgameStudentColor === "white" && headers.result === "1-0") ||
                      (endgameStudentColor === "black" && headers.result === "0-1")
                    }
                    timeMs={basicMateTimeMs}
                    record={trainingAreas.endgames.basicMates?.[basicMateId]}
                    onNext={handleNextBasicMate}
                    onAnalyze={changeToAnalysisMode}
                    onBack={() => void handleReturnToEndgames()}
                  />
                ) : gameState === "gameOver" && endgamePosition ? (
                  <Stack h="100%" justify="space-between">
                    <Stack align="center" justify="center" style={{ flex: 1 }} ta="center">
                      {endgameSuccess ? (
                        <IconTrophy size={52} color="var(--mantine-color-teal-6)" />
                      ) : (
                        <IconX size={52} color="var(--mantine-color-orange-6)" />
                      )}
                      <Text fz="xl" fw={700}>
                        {endgameSuccess === true
                          ? t("Endgame.Result.Completed", "Endgame completed")
                          : endgameSuccess === false
                            ? t("Endgame.Result.Failed", "Objective not reached")
                            : t("Endgame.Result.Finished", "Game over")}
                      </Text>
                      <Text c="dimmed" maw={430}>
                        {endgameSuccess === true
                          ? t(
                              "Endgame.Result.CompletedDesc",
                              "You achieved at least the expected result for this exercise.",
                            )
                          : endgameSuccess === false
                            ? t(
                                "Endgame.Result.FailedDesc",
                                "The objective of this exercise was not achieved. You can try again whenever you like.",
                              )
                            : t(
                                "Endgame.Result.NoObjectiveDesc",
                                "This endgame has no defined objective yet, so the result cannot be marked as completed.",
                              )}
                      </Text>
                      <Paper withBorder p="sm" w="100%" mt="sm">
                        <Group justify="space-between">
                          <Text size="sm">{t("Endgame.Objective.Label", "Objective")}</Text>
                          <Text size="sm" fw={600}>
                            {endgameObjective === "win"
                              ? t("Endgame.Objective.Win", "Win")
                              : endgameObjective === "draw"
                                ? t("Endgame.Objective.Draw", "Hold the draw")
                                : endgameObjective === "loss"
                                  ? t("Endgame.Objective.Loss", "Resist")
                                  : t("Endgame.Objective.Undefined", "To be defined")}
                          </Text>
                        </Group>
                        <Group justify="space-between" mt="xs">
                          <Text size="sm">{t("Endgame.Result.Label", "Result")}</Text>
                          <Text size="sm" fw={600}>
                            {headers.result}
                          </Text>
                        </Group>
                      </Paper>
                    </Stack>
                    <Stack>
                      {endgameSuccess === true && (
                        <Button color="teal" leftSection={<IconPlus />} onClick={handleNextEndgame}>
                          {t("Endgame.PlayNext", "Play the next endgame")}
                        </Button>
                      )}
                      {endgameSuccess !== true && endgameWatch.state.lostAtPly !== null && (
                        <Button
                          color="orange"
                          variant="light"
                          leftSection={<IconRefresh />}
                          onClick={() => handleRetryEndgameFrom(endgameWatch.state.retryPly)}
                        >
                          {t("Endgame.Watch.RetryFrom", "Retry from move {{move}}", {
                            move: moveNumberAfter(root.fen, endgameWatch.state.retryPly),
                          })}
                        </Button>
                      )}
                      <Button
                        variant={endgameSuccess === true ? "default" : "light"}
                        leftSection={<IconRefresh />}
                        onClick={handleRepeatEndgame}
                      >
                        {t("Endgame.TryAgain", "Try again")}
                      </Button>
                      <Button
                        variant="default"
                        leftSection={<IconZoomCheck />}
                        onClick={changeToAnalysisMode}
                      >
                        {t("Endgame.AnalyzeGame", "Analyze the game")}
                      </Button>
                      <Button
                        variant="subtle"
                        leftSection={<IconArrowLeft />}
                        onClick={() => void handleReturnToEndgames()}
                      >
                        {t("Endgame.BackToList", "Back to the endgame list")}
                      </Button>
                    </Stack>
                  </Stack>
                ) : (
                  <Stack h="100%">
                    <Box flex={1}>
                      {endgameWatch.enabled && endgameStudentColor && (
                        <Box mb="sm">
                          <EndgameObjectivePanel
                            watch={endgameWatch}
                            startFen={root.fen}
                            studentColor={endgameStudentColor}
                            objective={endgameObjective}
                            engine={objectiveEngine}
                            playing={gameState === "playing"}
                          />
                        </Box>
                      )}
                      {guidedActive && (
                        <Box mb="sm">
                          <GuidedPlayPanel
                            level={gameGuidedLevel}
                            guided={guided}
                            playerToMove={guidedPlayerToMove}
                          />
                        </Box>
                      )}
                      {inTournament && tournamentId && tournamentGameId && (
                        <Box mb="sm">
                          <TournamentGamePanel
                            tournamentId={tournamentId}
                            gameId={tournamentGameId}
                            phase={gameState === "playing" ? "playing" : "gameOver"}
                            starting={isStarting}
                            canStart={setupIsValid}
                            // A game aborted before the first move did not count and is played again.
                            onStart={() => void handleRematch()}
                          />
                        </Box>
                      )}
                      <GameInfo headers={headers} />
                      {generatorMode && gameState === "playing" && (
                        <Group justify="center" mt="sm" gap="xs">
                          <Loader size="xs" />
                          <Text size="sm" c="dimmed">
                            {t("ModelGame.WaitingForMove", {
                              defaultValue: "Waiting for {{player}}...",
                              player: pos?.turn === "black" ? headers.black : headers.white,
                            })}
                          </Text>
                        </Group>
                      )}
                    </Box>
                    <Group grow>
                      {gameState === "playing" &&
                        (endgamePosition || basicMateId) &&
                        trainingReturn && (
                          <Button
                            variant="subtle"
                            onClick={() => void handleReturnToEndgames()}
                            leftSection={<IconArrowLeft />}
                            loading={isAborting}
                          >
                            {t("Endgame.BackToList", "Back to the endgame list")}
                          </Button>
                        )}
                      {gameState === "playing" && (
                        <Button
                          variant="default"
                          color="red"
                          onClick={
                            isEngineVsEngine || canAbortBeforeFirstMove ? handleAbort : handleResign
                          }
                          leftSection={<IconX />}
                          loading={(isEngineVsEngine || canAbortBeforeFirstMove) && isAborting}
                        >
                          {isEngineVsEngine || canAbortBeforeFirstMove
                            ? t("Game.Abort", "Abort game")
                            : t("Game.Resign", "Resign")}
                        </Button>
                      )}
                      {gameState === "gameOver" && !generatorMode && trainingReturn && (
                        <Button
                          variant="default"
                          onClick={() => void navigate({ to: trainingReturn.to })}
                          leftSection={<IconArrowLeft />}
                        >
                          {trainingReturn.label}
                        </Button>
                      )}
                      {gameState === "gameOver" &&
                        !generatorMode &&
                        !trainingReturn &&
                        !inTournament &&
                        playRun &&
                        ((players.white.type === "human" && isEngineControlled(players.black)) ||
                          (players.black.type === "human" &&
                            isEngineControlled(players.white))) && (
                          <Button
                            variant="default"
                            onClick={() => void handleRematch()}
                            leftSection={<IconRefresh />}
                            loading={isStarting}
                          >
                            {t("Game.Rematch", "Rematch")}
                          </Button>
                        )}
                      {gameState === "gameOver" && !generatorMode && !inTournament && (
                        <Button
                          variant="default"
                          onClick={handleNewGame}
                          leftSection={<IconPlus />}
                        >
                          New Game
                        </Button>
                      )}
                      {gameState === "gameOver" && generatorMode && (
                        <>
                          <Button
                            variant="default"
                            onClick={handleRepeatModelGame}
                            leftSection={<IconRefresh />}
                          >
                            {t("ModelGame.Repeat", "Repeat configuration")}
                          </Button>
                          <Button
                            variant="default"
                            onClick={handleEditModelGame}
                            leftSection={<IconSettings />}
                          >
                            {t("ModelGame.Edit", "Edit setup")}
                          </Button>
                        </>
                      )}
                      <Button
                        variant="default"
                        onClick={() => changeToAnalysisMode()}
                        leftSection={<IconZoomCheck />}
                      >
                        Analyze
                      </Button>

                      {hasEngine && (
                        <>
                          {generatorMode && gameState === "gameOver" ? (
                            <Button
                              variant="default"
                              onClick={exportModelGameArtifacts}
                              leftSection={<IconFileExport size="1rem" />}
                            >
                              {t("ModelGame.Export", "Export PGN + manifest")}
                            </Button>
                          ) : !generatorMode ? (
                            <Button
                              variant="default"
                              onClick={exportGameManifest}
                              leftSection={<IconFileExport size="1rem" />}
                            >
                              {t("GameManifest.Export", "Export manifest")}
                            </Button>
                          ) : null}
                          <Button
                            variant="default"
                            onClick={() => toggleLogsOpened()}
                            leftSection={<IconFileText size="1rem" />}
                          >
                            Engine Logs
                          </Button>
                        </>
                      )}
                    </Group>
                  </Stack>
                ))}
            </>
          )}
          {generatorMode && batchState && (
            <ModelGameExperimentHistory
              requestedExperimentId={requestedExperimentId}
              showPanel={false}
            />
          )}
        </Paper>
      </Portal>
      {generatorMode && (
        <Modal
          opened={botLeagueOpened}
          onClose={() => toggleBotLeagueOpened(false)}
          title={t("BotLeague.Title", "Liga de bots")}
          size="xl"
        >
          <BotLeaguePanel id={activeTab ?? "model-game-generator"} embedded />
        </Modal>
      )}
      <PanelHeader zone="notation">
        {gameState === "settingUp" && editingMode ? (
          <PanelTitle>{t("Panels.EditPosition", "Edit position")}</PanelTitle>
        ) : (
          <NotationZoneHeader title={t("Panels.Notation", "Notation")} />
        )}
      </PanelHeader>
      <Portal target="#panel-notation">
        {gameState === "settingUp" && editingMode ? (
          <EditingCard
            boardRef={boardRef}
            setEditingMode={toggleEditingMode}
            selectedPiece={selectedPiece}
            setSelectedPiece={setSelectedPiece}
          />
        ) : (
          <Stack h="100%" gap="xs">
            <GameNotation
              topBar
              headerless
              controls={
                <BoardControls
                  editingMode={gameState === "settingUp" && editingMode}
                  toggleEditingMode={toggleEditingMode}
                  dirty={false}
                  canTakeBack={onePlayerIsEngine && !inTournament}
                  onTakeBack={onTakeBack}
                  disableVariations
                  allowEditing={gameState === "settingUp"}
                />
              }
            />
            <MoveControls flip />
          </Stack>
        )}
      </Portal>
    </>
  );
}

export default BoardGame;
