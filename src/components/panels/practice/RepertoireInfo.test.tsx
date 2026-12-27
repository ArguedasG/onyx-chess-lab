import { MantineProvider } from "@mantine/core";
import { createStore, Provider } from "jotai";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TreeStateContext } from "@/components/common/TreeStateContext";
import { activeTabAtom, referenceDbAtom, tabsAtom } from "@/state/atoms";
import { createTreeStore } from "@/state/store/tree";
import { type Opening, queryPositionMoves } from "@/utils/db";
import RepertoireInfo from "./RepertoireInfo";

vi.mock("@/utils/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/db")>()),
  queryPositionMoves: vi.fn(),
}));

let container: HTMLDivElement;
let root: Root;

async function renderWith(openings: Opening[]) {
  vi.mocked(queryPositionMoves).mockImplementation(async (_database, fens) =>
    fens.map(() => openings),
  );
  const store = createStore();
  store.set(tabsAtom, [
    { name: "Test", value: "tab", type: "analysis", gameOrigin: { kind: "none" } },
  ]);
  store.set(activeTabAtom, "tab");
  store.set(referenceDbAtom, "games.db3");
  await act(async () => {
    root.render(
      <Provider store={store}>
        <MantineProvider>
          <TreeStateContext.Provider value={createTreeStore()}>
            <RepertoireInfo />
          </TreeStateContext.Provider>
        </MantineProvider>
      </Provider>,
    );
  });
}

describe("RepertoireInfo", () => {
  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("shows moves whose games have no result", async () => {
    await renderWith([
      { move: "e4", white: 40, draw: 30, black: 20, unknown: 10 },
      { move: "d4", white: 0, draw: 0, black: 0, unknown: 5 },
    ]);
    expect(container.textContent).toContain("1. e4");
    expect(container.textContent).toContain("1. d4");
    // The bar compares the games that have a result; the count includes every game.
    expect(container.textContent).toContain("100");
    const sections = [...container.querySelectorAll(".mantine-Progress-label")];
    // 40, 30 and 20 of 90 finished games.
    expect(sections.slice(0, 3).map((label) => label.textContent)).toEqual(["45", "33", "22"]);
  });
});
