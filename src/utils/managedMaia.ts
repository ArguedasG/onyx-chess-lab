import type {
    ManagedAddon,
    ManagedAddonInstallation,
    ManagedMaiaInstallation,
    UciOptionConfig,
} from "@/bindings";
import { type LocalEngine, requiredEngineSettings } from "./engines";

export const MANAGED_MAIA_PROGRESS_ID = "managed_maia3";

/**
 * Whether Onyx installs Maia 3 by itself on this system: Windows x64, macOS (Apple Silicon needs
 * macOS 14 or newer) and Linux x64. Other architectures get a clear error from the installer.
 */
export function supportsManagedMaia(os: string | undefined): boolean {
    return os === "windows" || os === "macos" || os === "linux";
}

/**
 * The optional models of the "Complete" installation, in the order they are installed: DSC first,
 * since it adds the most (club and master level).
 */
export const MANAGED_ADDONS: readonly ManagedAddon[] = ["dsc-79m", "maia3-79m"];

/** Progress id of an optional model's installation. */
export function managedAddonProgressId(addon: ManagedAddon): string {
    return `managed_addon_${addon}`;
}

/** Whether an engine entry is an optional model of the managed installation (one kind or any). */
export function isManagedAddon(engine: LocalEngine, addon?: ManagedAddon): boolean {
    const kind = engine.managed?.provider === "onyx" ? engine.managed.kind : undefined;
    return kind !== undefined && kind !== "maia3" && (addon === undefined || kind === addon);
}

export function managedAddonToLocalEngine(
    installation: ManagedAddonInstallation,
    options: UciOptionConfig[],
    existingId?: string,
): LocalEngine {
    return {
        ...managedMaiaToLocalEngine(installation, options, existingId),
        managed: { provider: "onyx", kind: installation.addon, version: installation.version },
    };
}

export function managedMaiaToLocalEngine(
    installation: Pick<ManagedMaiaInstallation, "name" | "version" | "path" | "args" | "elo">,
    options: UciOptionConfig[],
    existingId?: string,
): LocalEngine {
    return {
        type: "local",
        id: existingId ?? crypto.randomUUID(),
        name: installation.name,
        version: installation.version,
        path: installation.path,
        args: installation.args,
        elo: installation.elo,
        loaded: true,
        settings: options
            .filter((option) => option.type !== "button")
            .filter((option) => requiredEngineSettings.includes(option.value.name))
            .map((option) => {
                const defaultValue = option.value.default;
                return {
                    name: option.value.name,
                    value: typeof defaultValue === "bigint" ? Number(defaultValue) : defaultValue,
                };
            }),
        managed: {
            provider: "onyx",
            kind: "maia3",
            version: installation.version,
        },
    };
}

const MANAGED_MAIA_PATH_PATTERN =
    /[\\/]managed[\\/]maia3[\\/]\.venv[\\/](scripts|bin)[\\/]maia3-5m(\.exe)?$/i;

export function isManagedMaia(engine: LocalEngine): boolean {
    if (engine.managed?.provider === "onyx" && engine.managed.kind === "maia3") {
        return true;
    }
    return MANAGED_MAIA_PATH_PATTERN.test(engine.path);
}
