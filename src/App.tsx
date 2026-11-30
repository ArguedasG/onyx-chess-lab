import {
  ActionIcon,
  Autocomplete,
  Badge,
  createTheme,
  Input,
  localStorageColorSchemeManager,
  MantineProvider,
  Textarea,
  TextInput,
} from "@mantine/core";
import { Notifications, notifications } from "@mantine/notifications";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { getMatches } from "@tauri-apps/plugin-cli";
import { listen } from "@tauri-apps/api/event";
import { attachConsole, info, warn } from "@tauri-apps/plugin-log";
import { getDefaultStore, useAtom, useAtomValue, useSetAtom } from "jotai";
import { ContextMenuProvider } from "mantine-contextmenu";
import PieceSetStyle from "@/components/common/PieceSetStyle";
import { useEffect, useRef } from "react";
import { DndProvider } from "react-dnd";
import { HTML5Backend } from "react-dnd-html5-backend";
import {
  activeTabAtom,
  databaseConversionStateAtom,
  fontSizeAtom,
  pieceSetAtom,
  primaryColorAtom,
  referenceDbAtom,
  sessionsAtom,
  spellCheckAtom,
  storedDatabasesDirAtom,
  storedDocumentDirAtom,
  storedEnginesDirAtom,
  storedPuzzlesDirAtom,
  tabsAtom,
} from "./state/atoms";

import "@/styles/chessgroundBaseOverride.css";
import "@/styles/chessgroundColorsOverride.css";

import "@mantine/charts/styles.css";
import "@mantine/core/styles.css";
import "@mantine/dates/styles.css";
import "@mantine/notifications/styles.css";
import "@mantine/tiptap/styles.css";

import "mantine-contextmenu/styles.css";
import "mantine-datatable/styles.css";

import "@/styles/global.css";

import { commands } from "./bindings";
import i18n from "i18next";
import { takeEnCroissantNoticePending } from "@/utils/identifierMigration";
import { type DataFolderMoveNotice, takeDataFolderMoveNotice } from "@/utils/dataFolderMove";
import { openFile } from "./utils/files";
import { migrateAndHydrateLichessTokens, persistLichessToken } from "./utils/secureLichessTokens";

const colorSchemeManager = localStorageColorSchemeManager({
  key: "mantine-color-scheme",
});

import AppUpdater from "@/components/AppUpdater";
import WhatsNewModal from "@/components/WhatsNewModal";
import ErrorComponent from "@/components/ErrorComponent";
import LanguageChoiceModal from "@/components/LanguageChoiceModal";
import { EngineSetupModal } from "@/components/engines/RecommendedEngines";
import {
  engineSetupOpenAtom,
  maiaNeedsRepairAtom,
  maiaRepairInterruptedAtom,
} from "@/hooks/useRecommendedEngines";
import { finishLichessLogin } from "@/utils/lichess/login";
import { getDatabasesDir, getDocumentDir, getEnginesDir, getPuzzlesDir } from "@/utils/directories";
import { initUserAgent } from "@/utils/http";
import { getLichessAccount } from "@/utils/lichess/api";
import { routeTree } from "./routeTree.gen";

export type Dirs = {
  documentDir: string;
  databasesDir: string;
  enginesDir: string;
  puzzlesDir: string;
};

const router = createRouter({
  routeTree,
  defaultErrorComponent: ErrorComponent,
  context: {
    loadDirs: async () => {
      const store = getDefaultStore();

      const documentDir = await getDocumentDir();
      const databasesDir = await getDatabasesDir();
      const enginesDir = await getEnginesDir();
      const puzzlesDir = await getPuzzlesDir();

      if (!store.get(storedDocumentDirAtom)) {
        store.set(storedDocumentDirAtom, documentDir);
      }

      if (!store.get(storedDatabasesDirAtom)) {
        store.set(storedDatabasesDirAtom, databasesDir);
      }

      if (!store.get(storedEnginesDirAtom)) {
        store.set(storedEnginesDirAtom, enginesDir);
      }

      if (!store.get(storedPuzzlesDirAtom)) {
        store.set(storedPuzzlesDirAtom, puzzlesDir);
      }

      return {
        documentDir,
        databasesDir,
        enginesDir,
        puzzlesDir,
      } as Dirs;
    },
  },
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const preloadReferenceDb = async (store: ReturnType<typeof getDefaultStore>) => {
  const referenceDb = store.get(referenceDbAtom);
  if (referenceDb) {
    info(`Preloading reference database: ${referenceDb}`);
    commands.preloadReferenceDb(referenceDb).catch((e: unknown) => {
      info(`Failed to preload reference database: ${e}`);
    });
  }
};

/** Tells the user, after the reload a folder move needs, what moved and what stayed behind. */
function showDataFolderMoveNotice(notice: DataFolderMoveNotice) {
  const lines = [
    i18n.t("Settings.Directories.Move.Done", "Moved {{count}} items to {{folder}}.", {
      count: notice.moved.length,
      folder: notice.to,
    }),
  ];
  if (notice.skipped.length > 0) {
    lines.push(
      i18n.t(
        "Settings.Directories.Move.Skipped",
        "Left in the old folder because the new one already had them: {{names}}",
        { names: notice.skipped.join(", ") },
      ),
    );
  }
  if (notice.leftovers.length > 0) {
    lines.push(
      i18n.t(
        "Settings.Directories.Move.Leftovers",
        "Copied, but the old copy could not be deleted: {{names}}. You can delete it yourself.",
        { names: notice.leftovers.join(", ") },
      ),
    );
  }
  const incomplete = notice.skipped.length > 0 || notice.leftovers.length > 0;
  notifications.show({
    color: incomplete ? "yellow" : "green",
    title: i18n.t("Settings.Directories.Move.DoneTitle", "Folder moved"),
    message: lines.join(" "),
    autoClose: incomplete ? false : 8000,
  });
}

function useAppStartup() {
  const initialized = useRef(false);
  const [, setTabs] = useAtom(tabsAtom);
  const [, setActiveTab] = useAtom(activeTabAtom);

  useEffect(() => {
    if (initialized.current) return;
    initialized.current = true;

    const startupSequence = async () => {
      await commands.closeSplashscreen();
      await initUserAgent();

      const detach = await attachConsole();
      info("React app started successfully");

      const store = getDefaultStore();
      try {
        const sessions = store.get(sessionsAtom);
        store.set(sessionsAtom, await migrateAndHydrateLichessTokens(sessions));
      } catch (error) {
        warn(`Could not migrate Lichess credentials to secure storage: ${error}`);
      }
      try {
        const matches = await getMatches();
        if (matches.args.file.occurrences > 0) {
          info(`Opening file from command line: ${matches.args.file.value}`);
          if (typeof matches.args.file.value === "string") {
            const file = matches.args.file.value;
            openFile(file, setTabs, setActiveTab);
          }
        }
      } catch (e) {
        warn(`Failed to parse CLI args: ${e}`);
      }

      await preloadReferenceDb(store);

      try {
        const enginesDir = await getEnginesDir();
        const maiaStatus = await commands.getManagedMaiaStatus(enginesDir);
        if (maiaStatus.status === "ok" && maiaStatus.data.needsRepair) {
          store.set(maiaNeedsRepairAtom, true);
          store.set(maiaRepairInterruptedAtom, maiaStatus.data.interrupted);
          store.set(engineSetupOpenAtom, "maia");
        }
      } catch (error) {
        warn(`Could not check managed Maia status on startup: ${error}`);
      }

      if (takeEnCroissantNoticePending()) {
        notifications.show({
          autoClose: false,
          title: i18n.t("Migration.EnCroissant.Title", "Your shared data moved to Onyx"),
          message: i18n.t(
            "Migration.EnCroissant.Body",
            "Onyx and En Croissant used to share one data folder. Onyx now has its own, so your databases, engines and settings moved with it, and En Croissant will start empty. Nothing was deleted.",
          ),
        });
        void commands.acknowledgeEnCroissantNotice();
      }

      const moveNotice = takeDataFolderMoveNotice();
      if (moveNotice) {
        showDataFolderMoveNotice(moveNotice);
      }

      return detach;
    };

    let detachFn: (() => void) | undefined;
    startupSequence().then((fn) => {
      detachFn = fn;
    });

    return () => {
      if (detachFn) detachFn();
    };
  }, [setTabs, setActiveTab]);
}

function useLichessOAuthSessionListener() {
  useEffect(() => {
    const store = getDefaultStore();
    let disposed = false;
    let stopListening: (() => void) | undefined;

    void listen<string>("access_token", (event) => {
      void (async () => {
        try {
          const token = event.payload;
          const account = await getLichessAccount({ token });
          if (!account) {
            warn("Lichess OAuth completed, but the account could not be loaded");
            finishLichessLogin(null);
            return;
          }

          const alias = sessionStorage.getItem("lichess_player_alias") || account.username;
          sessionStorage.removeItem("lichess_player_alias");
          const normalizedUsername = account.username.toLowerCase();
          store.set(sessionsAtom, (sessions) => [
            ...sessions.filter(
              (session) => session.lichess?.username.toLowerCase() !== normalizedUsername,
            ),
            {
              lichess: { accessToken: token, username: account.username, account },
              player: alias,
              updatedAt: Date.now(),
            },
          ]);
          void persistLichessToken(account.username, token);
          finishLichessLogin(account.username);
        } catch (error) {
          finishLichessLogin(null);
          warn(`Could not finish Lichess OAuth authentication: ${error}`);
        }
      })();
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stopListening = unlisten;
      })
      .catch((error) => warn(`Could not listen for Lichess OAuth completion: ${error}`));

    return () => {
      disposed = true;
      stopListening?.();
    };
  }, []);
}

export default function App() {
  useLichessOAuthSessionListener();
  const primaryColor = useAtomValue(primaryColorAtom);
  const pieceSet = useAtomValue(pieceSetAtom);
  const fontSize = useAtomValue(fontSizeAtom);
  const spellCheck = useAtomValue(spellCheckAtom);
  const setDatabaseConversionState = useSetAtom(databaseConversionStateAtom);

  useAppStartup();

  useEffect(() => {
    document.documentElement.style.fontSize = `${fontSize}%`;
  }, [fontSize]);

  useEffect(() => {
    let unlistenProgress: (() => void) | undefined;
    let unlistenPhase: (() => void) | undefined;

    void listen<[number, number, string | null]>("convert_progress", (event) => {
      const [totalGames, elapsedMs, sourceFileName] = event.payload;
      setDatabaseConversionState((prev) => ({
        ...prev,
        inProgress: true,
        totalGames,
        elapsedSeconds: elapsedMs / 1000,
        sourceFileName: sourceFileName ?? prev.sourceFileName,
      }));
    }).then((fn) => {
      unlistenProgress = fn;
    });

    void listen<"importing" | "indexing" | "finalizing">("convert_phase", (event) => {
      setDatabaseConversionState((prev) => ({
        ...prev,
        inProgress: true,
        phase: event.payload,
      }));
    }).then((fn) => {
      unlistenPhase = fn;
    });

    return () => {
      unlistenProgress?.();
      unlistenPhase?.();
    };
  }, [setDatabaseConversionState]);

  const theme = createTheme({
    primaryColor,
    colors: {
      dark: [
        "#C1C2C5",
        "#A6A7AB",
        "#909296",
        "#5c5f66",
        "#373A40",
        "#2C2E33",
        "#25262b",
        "#1A1B1E",
        "#141517",
        "#101113",
      ],
    },
    components: {
      ActionIcon: ActionIcon.extend({
        defaultProps: {
          variant: "transparent",
          color: "gray",
        },
      }),
      Badge: Badge.extend({
        styles: {
          root: { flexShrink: 0 },
        },
      }),
      TextInput: TextInput.extend({ defaultProps: { spellCheck } }),
      Autocomplete: Autocomplete.extend({ defaultProps: { spellCheck } }),
      Textarea: Textarea.extend({ defaultProps: { spellCheck } }),
      Input: Input.extend({
        defaultProps: {
          // @ts-expect-error - Solve mantine input type check
          spellCheck,
        },
      }),
    },
  });

  return (
    <DndProvider backend={HTML5Backend}>
      <PieceSetStyle pieceSet={pieceSet} />

      <MantineProvider
        colorSchemeManager={colorSchemeManager}
        defaultColorScheme="dark"
        theme={theme}
      >
        <ContextMenuProvider>
          <Notifications />
          <LanguageChoiceModal />
          <AppUpdater />
          <WhatsNewModal />
          <EngineSetupModal />
          <RouterProvider router={router} />
        </ContextMenuProvider>
      </MantineProvider>
    </DndProvider>
  );
}
