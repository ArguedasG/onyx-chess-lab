import { AppShell } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import {
  createRootRouteWithContext,
  Outlet,
  useLocation,
  useNavigate,
} from "@tanstack/react-router";
import { TauriEvent } from "@tauri-apps/api/event";
import { Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import { appLogDir, resolve } from "@tauri-apps/api/path";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { open } from "@tauri-apps/plugin-dialog";
import { platform } from "@tauri-apps/plugin-os";
import { exit } from "@tauri-apps/plugin-process";
import { openPath, openUrl } from "@tauri-apps/plugin-opener";
import { useAtom, useAtomValue } from "jotai";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useHotkeys } from "react-hotkeys-hook";
import { useTranslation } from "react-i18next";
import useSWRImmutable from "swr/immutable";
import { match } from "ts-pattern";
import type { Dirs } from "@/App";
import AboutModal from "@/components/About";
import ConfirmDialogHost from "@/components/common/ConfirmDialogHost";
import { confirmDialog } from "@/utils/confirmDialog";
import { SideBar } from "@/components/Sidebar";
import TopBar from "@/components/TopBar";
import { WorkspaceTabs } from "@/components/tabs/BoardsPage";
import { requestAppUpdateCheck } from "@/utils/appUpdater";
import { requestWhatsNew } from "@/utils/changelog";
import { isTrainingPath } from "@/utils/trainingTabs";
import {
  activeTabAtom,
  nativeBarAtom,
  reuseEmptyAnalysisTabAtom,
  showSidebarAtom,
  showTabBarAtom,
  startScreenAtom,
  sidebarExpandedAtom,
  tabsAtom,
} from "@/state/atoms";
import { keyMapAtom } from "@/state/keybinds";
import { useReleaseFocusAfterClick } from "@/hooks/useReleaseFocusAfterClick";
import { TRAINING_AREAS_KEY, trainingAreasStorage } from "@/state/trainingAreas";
import { openFile } from "@/utils/files";
import { toggleFullscreen } from "@/utils/fullscreen";
import { createTab, isEmptyAnalysisTab, startTab, unusedTabLike } from "@/utils/tabs";

type MenuGroup = {
  label: string;
  options: MenuAction[];
};

type MenuAction = {
  id?: string;
  label: string;
  shortcut?: string;
  action?: () => void;
  item?: "Hide" | "Copy" | "Cut" | "Paste" | "SelectAll" | "Undo" | "Redo" | "Quit";
};

async function createMenu(menuActions: MenuGroup[]) {
  const items = await Promise.all(
    menuActions.map(async (group) => {
      const submenuItems = await Promise.all(
        group.options.map(async (option) => {
          return match(option.label)
            .with("divider", () =>
              PredefinedMenuItem.new({
                item: "Separator",
              }),
            )
            .otherwise(() => {
              if (option.item) {
                return PredefinedMenuItem.new({
                  text: option.label,
                  item: option.item,
                });
              }

              return MenuItem.new({
                id: option.id,
                text: option.label,
                accelerator: option.shortcut,
                action: option.action,
              });
            });
        }),
      );

      return Submenu.new({
        text: group.label,
        items: submenuItems,
      });
    }),
  );

  return Menu.new({
    items: items,
  });
}

export const Route = createRootRouteWithContext<{
  loadDirs: () => Promise<Dirs>;
}>()({
  component: RootLayout,
});

function RootLayout() {
  const pathname = useLocation({ select: (location) => location.pathname });
  const isNative = useAtomValue(nativeBarAtom);
  const navigate = useNavigate();

  const [tabs, setTabs] = useAtom(tabsAtom);
  const [activeTab, setActiveTab] = useAtom(activeTabAtom);
  const reuseEmptyAnalysisTab = useAtomValue(reuseEmptyAnalysisTabAtom);
  const sidebarExpanded = useAtomValue(sidebarExpandedAtom);
  const startScreen = useAtomValue(startScreenAtom);

  const { t } = useTranslation();

  const openNewFile = useCallback(async () => {
    const selected = await open({
      multiple: false,
      filters: [{ name: "PGN file", extensions: ["pgn"] }],
    });
    if (typeof selected === "string") {
      navigate({ to: "/" });
      const currentTab = tabs.find((tab) => tab.value === activeTab);
      openFile(selected, setTabs, setActiveTab, {
        reuseTabId:
          reuseEmptyAnalysisTab && isEmptyAnalysisTab(currentTab) ? currentTab?.value : undefined,
      });
    }
  }, [activeTab, navigate, reuseEmptyAnalysisTab, setActiveTab, setTabs, tabs]);

  const createNewTab = useCallback(() => {
    navigate({ to: "/" });
    const target = startTab(startScreen);
    const unused = unusedTabLike(tabs, activeTab, target.type);
    if (unused) setActiveTab(unused.value);
    else createTab({ tab: target, setTabs, setActiveTab });
  }, [activeTab, navigate, setActiveTab, setTabs, startScreen, tabs]);

  const openSettings = useCallback(async () => {
    navigate({ to: "/settings" });
  }, [navigate]);

  const switchFullscreen = useCallback(() => toggleFullscreen(getCurrentWindow()), []);

  const [keyMap] = useAtom(keyMapAtom);
  useReleaseFocusAfterClick();

  const [showSidebar, setShowSidebar] = useAtom(showSidebarAtom);
  const [showTabBar, setShowTabBar] = useAtom(showTabBarAtom);
  // Hiding a bar says how to bring it back, so nobody is left without the navigation.
  const announceHidden = useCallback(
    (title: string, keys: string) =>
      notifications.show({
        title,
        message: t("Layout.HiddenHint", "Press {{keys}} to show it again.", {
          keys: keys.replace(/\w/g, (c) => c.toUpperCase()),
        }),
      }),
    [t],
  );
  const toggleSidebar = useCallback(() => {
    if (showSidebar) {
      announceHidden(t("Layout.SidebarHidden", "Sidebar hidden"), keyMap.TOGGLE_SIDEBAR.keys);
    }
    setShowSidebar(!showSidebar);
  }, [announceHidden, keyMap, setShowSidebar, showSidebar, t]);
  const toggleTabBar = useCallback(() => {
    if (showTabBar) {
      announceHidden(t("Layout.TabBarHidden", "Tab bar hidden"), keyMap.TOGGLE_TAB_BAR.keys);
    }
    setShowTabBar(!showTabBar);
  }, [announceHidden, keyMap, setShowTabBar, showTabBar, t]);

  useHotkeys(keyMap.NEW_TAB.keys, createNewTab);
  useHotkeys(keyMap.OPEN_FILE.keys, openNewFile);
  useHotkeys(keyMap.TOGGLE_SIDEBAR.keys, toggleSidebar, { enableOnFormTags: true });
  useHotkeys(keyMap.TOGGLE_TAB_BAR.keys, toggleTabBar, { enableOnFormTags: true });
  const [opened, setOpened] = useState(false);

  const isMacOS = platform() === "macos";
  // On macOS the menu already handles this shortcut; answering it here too would undo it.
  useHotkeys(keyMap.TOGGLE_FULLSCREEN.keys, switchFullscreen, {
    enabled: !isMacOS,
    enableOnFormTags: true,
    preventDefault: true,
  });

  const menuActions: MenuGroup[] = useMemo(() => {
    const aboutOption = {
      label: t("Menu.Help.About"),
      id: "about",
      action: () => setOpened(true),
    };
    const whatsNewOption = {
      label: t("Menu.Help.WhatsNew", "What's new"),
      id: "whats_new",
      action: requestWhatsNew,
    };
    const checkForUpdatesOption = {
      label: t("Menu.Help.CheckUpdate"),
      id: "check_for_updates",
      action: requestAppUpdateCheck,
    };
    const appMenu: MenuGroup = {
      label: "Application Menu",
      options: [
        {
          label: t("Menu.Application.About", {
            defaultValue: t("Menu.Help.About"),
          }),
          id: aboutOption.id,
          action: aboutOption.action,
        },
        checkForUpdatesOption,
        whatsNewOption,
        { label: "divider" },
        {
          label: t("SideBar.Settings") + "...",
          id: "settings",
          shortcut: "cmd+,",
          action: openSettings,
        },
        {
          label: t("Menu.Application.Hide"),
          item: "Hide",
        },
        { label: "divider" },
        {
          label: t("Menu.Application.Quit", {
            defaultValue: t("Menu.File.Exit"),
          }),
          item: "Quit",
        },
      ],
    };
    const macOSEditMenu: MenuGroup = {
      label: t("Menu.Edit"),
      options: [
        { label: t("Menu.Edit.Undo"), item: "Undo" },
        { label: t("Menu.Edit.Redo"), item: "Redo" },
        { label: "divider" },
        { label: t("Menu.Edit.Copy"), item: "Copy" },
        { label: t("Menu.Edit.Cut"), item: "Cut" },
        { label: t("Menu.Edit.Paste"), item: "Paste" },
        { label: "divider" },
        { label: t("Menu.Edit.SelectAll"), item: "SelectAll" },
      ],
    };

    return [
      ...(isMacOS ? [appMenu] : []),
      {
        label: t("Menu.File"),
        options: [
          {
            label: t("Menu.File.NewTab"),
            id: "new_tab",
            shortcut: keyMap.NEW_TAB.keys,
            action: createNewTab,
          },
          {
            label: t("Menu.File.OpenFile"),
            id: "open_file",
            shortcut: keyMap.OPEN_FILE.keys,
            action: openNewFile,
          },
          ...(!isMacOS
            ? [
                {
                  label: t("Menu.File.Exit"),
                  id: "exit",
                  action: () => exit(0),
                },
              ]
            : []),
        ],
      },
      ...(!isMacOS ? [] : [macOSEditMenu]),
      {
        label: t("Menu.View"),
        options: [
          {
            label: t("Menu.View.ToggleSidebar", "Show or hide the sidebar"),
            id: "toggle_sidebar",
            shortcut: keyMap.TOGGLE_SIDEBAR.keys,
            action: toggleSidebar,
          },
          {
            label: t("Menu.View.ToggleTabBar", "Show or hide the tab bar"),
            id: "toggle_tabbar",
            shortcut: keyMap.TOGGLE_TAB_BAR.keys,
            action: toggleTabBar,
          },
          {
            label: t("Menu.View.Reload"),
            id: "reload",
            shortcut: "Ctrl+R",
            action: () => location.reload(),
          },
          {
            label: t("Menu.View.Fullscreen", {
              defaultValue: "Toggle Fullscreen",
            }),
            id: "toggle_fullscreen",
            shortcut: keyMap.TOGGLE_FULLSCREEN.keys,
            action: switchFullscreen,
          },
        ],
      },
      {
        label: t("Menu.Help"),
        options: [
          {
            label: t("Menu.Help.Documentation"),
            id: "documentation",
            action: () => openUrl("https://github.com/ArguedasG/onyx-chess-lab#readme"),
          },
          {
            label: t("Menu.Help.ClearSavedData"),
            id: "clear_saved_data",
            action: () => {
              confirmDialog({
                title: t("Menu.Help.ClearSavedData"),
                message: t("Menu.Help.ClearSavedData.Confirm"),
                confirmLabel: t("Menu.Help.ClearSavedData.Action", "Clear data"),
                danger: true,
              }).then(async (res) => {
                if (res) {
                  // Training data lives in a file now; move it aside so a reset stays recoverable.
                  await trainingAreasStorage.archive(TRAINING_AREAS_KEY, `cleared-${Date.now()}`);
                  localStorage.clear();
                  sessionStorage.clear();
                  location.reload();
                }
              });
            },
          },
          {
            label: t("Menu.Help.OpenLogs"),
            id: "logs",
            action: async () => {
              // Release builds write here (see the log plugin in src-tauri/src/main.rs).
              const path = await resolve(await appLogDir(), "onyx-chess-lab.log");
              notifications.show({
                title: t("Menu.Help.OpenLogs"),
                message: t("Menu.Help.OpenLogs.Desc", { path }),
              });
              await openPath(path);
            },
          },
          { label: "divider" },
          ...(!isMacOS ? [checkForUpdatesOption, whatsNewOption, aboutOption] : []),
        ],
      },
    ];
  }, [
    createNewTab,
    isMacOS,
    keyMap,
    openNewFile,
    openSettings,
    t,
    switchFullscreen,
    toggleSidebar,
    toggleTabBar,
  ]);

  const { data: menu } = useSWRImmutable(["menu", menuActions], () => createMenu(menuActions));

  useEffect(() => {
    if (!menu) return;
    if (
      isNative ||
      (import.meta.env.VITE_PLATFORM !== "win32" && import.meta.env.VITE_PLATFORM !== "linux")
    ) {
      menu.setAsAppMenu();
      getCurrentWindow().setDecorations(true);
    } else {
      Menu.new().then((m) => m.setAsAppMenu());
      getCurrentWindow().setDecorations(false);
    }
  }, [menu, isNative]);

  useEffect(() => {
    const unlisten = getCurrentWindow().listen(TauriEvent.DRAG_DROP, (event) => {
      const payload = event.payload as { paths: string[] };
      if (payload?.paths) {
        const pgnFiles = payload.paths.filter((path) => path.toLowerCase().endsWith(".pgn"));

        if (pgnFiles.length > 0) {
          navigate({ to: "/" });
          const currentTab = tabs.find((tab) => tab.value === activeTab);
          const reusableTabId =
            reuseEmptyAnalysisTab && isEmptyAnalysisTab(currentTab) ? currentTab?.value : undefined;
          for (const [index, file] of pgnFiles.entries()) {
            openFile(file, setTabs, setActiveTab, {
              reuseTabId: index === 0 ? reusableTabId : undefined,
            });
          }
        }
      }
    });

    return () => {
      unlisten.then((fn) => fn());
    };
  }, [activeTab, navigate, reuseEmptyAnalysisTab, setTabs, setActiveTab, tabs]);

  return (
    <AppShell
      navbar={{
        width: sidebarExpanded ? "11rem" : "3rem",
        breakpoint: 0,
        collapsed: { desktop: !showSidebar, mobile: !showSidebar },
      }}
      header={
        isNative ||
        (import.meta.env.VITE_PLATFORM !== "win32" && import.meta.env.VITE_PLATFORM !== "linux")
          ? undefined
          : {
              height: "2.25rem",
            }
      }
      styles={{
        main: {
          height: "100vh",
          overflow: "auto",
          userSelect: "none",
        },
      }}
    >
      <AboutModal opened={opened} setOpened={setOpened} />
      <ConfirmDialogHost />
      {!isNative &&
        (import.meta.env.VITE_PLATFORM === "win32" ||
          import.meta.env.VITE_PLATFORM === "linux") && (
          <AppShell.Header>
            <TopBar menuActions={menuActions} />
          </AppShell.Header>
        )}
      {showSidebar && (
        <AppShell.Navbar>
          <SideBar />
        </AppShell.Navbar>
      )}
      <AppShell.Main>
        {pathname === "/" || isTrainingPath(pathname) ? (
          <WorkspaceTabs>
            <Outlet />
          </WorkspaceTabs>
        ) : (
          <Outlet />
        )}
      </AppShell.Main>
    </AppShell>
  );
}
