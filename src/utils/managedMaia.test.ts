import { describe, expect, it } from "vitest";
import type { ManagedMaiaInstallation, UciOptionConfig } from "@/bindings";
import { withManagedAddon, withManagedMaia } from "./engineSetup";
import type { LocalEngine } from "./engines";
import {
    isManagedAddon,
    isManagedMaia,
    managedMaiaToLocalEngine,
    supportsManagedMaia,
} from "./managedMaia";

const installation: ManagedMaiaInstallation = {
    name: "Maia 3 5M",
    version: "0.1.0",
    path: "C:\\engines\\managed\\maia3\\.venv\\Scripts\\maia3-5m.exe",
    args: ["--local-files-only"],
    elo: 2600,
    installedSizeMb: 660,
    requiredFreeSpaceMb: 1500,
    sourceUrl: "https://github.com/CSSLab/maia3",
    sourceRevision: "source-revision",
    modelUrl: "https://huggingface.co/UofTCSSLab/Maia3-5M",
    modelRevision: "model-revision",
    modelSha256: "model-sha256",
    license: "AGPL-3.0",
    pythonVersion: "3.11.16",
    uvVersion: "0.12.10",
};

describe("managed Maia registration", () => {
    it("keeps the existing identity during repair and stores only supported defaults", () => {
        const options: UciOptionConfig[] = [
            {
                type: "spin",
                value: {
                    name: "MultiPV",
                    default: BigInt(1),
                    min: BigInt(1),
                    max: BigInt(10),
                },
            },
            { type: "button", value: { name: "Clear Hash" } },
            { type: "string", value: { name: "Model", default: "maia3-5m" } },
        ];

        const engine = managedMaiaToLocalEngine(installation, options, "existing-maia");

        expect(engine.id).toBe("existing-maia");
        expect(engine.settings).toEqual([{ name: "MultiPV", value: 1 }]);
        expect(engine.args).toContain("--local-files-only");
        expect(isManagedMaia(engine)).toBe(true);
    });

    it("does not classify a manually configured Maia engine as Onyx-managed", () => {
        expect(
            isManagedMaia({
                type: "local",
                id: "manual",
                name: "Maia 3 manual",
                version: "",
                path: "C:\\maia3.exe",
                args: [],
            }),
        ).toBe(false);
    });

    it("recognizes legacy managed Maia entries without metadata and collapses duplicates", () => {
        const legacyManaged = {
            type: "local" as const,
            id: "legacy-managed",
            name: "Maia 3 5M",
            version: "0.1.0",
            path: "C:\\Users\\me\\AppData\\Roaming\\io.github.arguedasg.onyxchesslab\\engines\\managed\\maia3\\.venv\\Scripts\\maia3-5m.exe",
            args: [],
        };
        const manualMaia = {
            type: "local" as const,
            id: "manual-maia",
            name: "Maia3",
            version: "",
            path: "C:\\Users\\me\\AppData\\Local\\ChessLab\\maia3\\.venv\\Scripts\\maia3-5m.exe",
            args: [],
        };
        const fresh = managedMaiaToLocalEngine(installation, [], legacyManaged.id);

        expect(isManagedMaia(legacyManaged)).toBe(true);
        expect(isManagedMaia(manualMaia)).toBe(false);

        const next = withManagedMaia([manualMaia, legacyManaged, { ...fresh, id: "dup" }], fresh);
        expect(next).toHaveLength(2);
        expect(next[0].id).toBe("manual-maia");
        expect(next[1].id).toBe("legacy-managed");
    });
});

describe("optional models of the managed Maia", () => {
    const entry = (id: string, kind: "maia3" | "maia3-79m" | "dsc-79m"): LocalEngine => ({
        type: "local",
        id,
        name: kind,
        version: "0.1.0",
        path: `C:/engines/managed/maia3/.venv/Scripts/${kind}.exe`,
        args: [],
        managed: { provider: "onyx", kind, version: "0.1.0" },
    });

    it("replaces only the entry of the same model and keeps Maia and the other model", () => {
        const engines = [
            entry("maia", "maia3"),
            entry("dsc-old", "dsc-79m"),
            entry("big", "maia3-79m"),
        ];
        const result = withManagedAddon(engines, entry("dsc-new", "dsc-79m"));
        expect(result.map((engine) => engine.id)).toEqual(["maia", "big", "dsc-new"]);
    });

    it("tells the optional models apart from Maia itself", () => {
        expect(isManagedAddon(entry("maia", "maia3"))).toBe(false);
        expect(isManagedAddon(entry("dsc", "dsc-79m"))).toBe(true);
        expect(isManagedAddon(entry("dsc", "dsc-79m"), "maia3-79m")).toBe(false);
    });
});

describe("managed Maia availability", () => {
    it("offers the guided installation on Windows, macOS and Linux", () => {
        expect(supportsManagedMaia("windows")).toBe(true);
        expect(supportsManagedMaia("macos")).toBe(true);
        expect(supportsManagedMaia("linux")).toBe(true);
    });

    it("does not offer it on other systems or before the platform is known", () => {
        expect(supportsManagedMaia("android")).toBe(false);
        expect(supportsManagedMaia("ios")).toBe(false);
        expect(supportsManagedMaia(undefined)).toBe(false);
    });
});
