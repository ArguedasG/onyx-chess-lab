import { Anchor, Badge, Button, Divider, Group, Stack, Text } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { useAtom } from "jotai";
import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  commands,
  type ManagedAddon,
  type ManagedAddonInstallation,
  type ManagedAddonStatus,
  type Result,
} from "@/bindings";
import { enginesAtom } from "@/state/atoms";
import { getEnginesDir } from "@/utils/directories";
import {
  installManagedAddonEngine,
  registerManagedAddon,
  withManagedAddon,
} from "@/utils/engineSetup";
import type { LocalEngine } from "@/utils/engines";
import { isManagedAddon, managedAddonProgressId } from "@/utils/managedMaia";
import ProgressButton from "../common/ProgressButton";

function resultValue<T>(result: Result<T, string>): T {
  if (result.status === "ok") return result.data;
  throw new Error(result.error);
}

/**
 * Optional models added to the managed Maia installation (Maia 3 79M, DSC-79M): each one is
 * downloaded only when asked for, verified, and added to the engines as its own entry.
 */
export default function ManagedAddonsSection({ opened }: { opened: boolean }) {
  const { t } = useTranslation();
  const [allEngines, setEngines] = useAtom(enginesAtom);
  const [statuses, setStatuses] = useState<ManagedAddonStatus[]>([]);
  const [busy, setBusy] = useState<ManagedAddon | null>(null);

  const texts: Record<ManagedAddon, { title: string; description: string }> = {
    "maia3-79m": {
      title: t("Engines.ManagedAddon.Maia79m.Title", "Maia 3 79M · more accurate"),
      description: t(
        "Engines.ManagedAddon.Maia79m.Description",
        "Predicts human moves better at every level. About five times slower than the standard Maia.",
      ),
    },
    "dsc-79m": {
      title: t("Engines.ManagedAddon.Dsc79m.Title", "DSC-79M · club and master level"),
      description: t(
        "Engines.ManagedAddon.Dsc79m.Description",
        "The most faithful human model from about 1300 rating. Fast.",
      ),
    },
  };

  const refresh = useCallback(async () => {
    try {
      setStatuses(resultValue(await commands.getManagedAddonsStatus(await getEnginesDir())));
    } catch {
      setStatuses([]);
    }
  }, []);

  useEffect(() => {
    if (opened) void refresh();
  }, [opened, refresh]);

  const existingId = useCallback(
    (addon: ManagedAddon) =>
      (allEngines ?? []).find(
        (engine): engine is LocalEngine => engine.type === "local" && isManagedAddon(engine, addon),
      )?.id,
    [allEngines],
  );

  const register = useCallback(
    async (installation: ManagedAddonInstallation) => {
      const entry = await registerManagedAddon(installation, existingId(installation.addon));
      setEngines(async (previous) => withManagedAddon(await previous, entry));
    },
    [existingId, setEngines],
  );

  const install = useCallback(
    async (status: ManagedAddonStatus) => {
      const name = status.installation.name;
      setBusy(status.addon);
      try {
        const entry = await installManagedAddonEngine(status.addon, existingId(status.addon));
        setEngines(async (previous) => withManagedAddon(await previous, entry));
        notifications.show({
          color: "green",
          message: t(
            "Engines.ManagedAddon.InstallSuccess",
            "{{name}} was installed and added to your engines.",
            { name },
          ),
        });
      } catch (error) {
        await commands.clearProgress(managedAddonProgressId(status.addon));
        notifications.show({
          color: String(error).toLowerCase().includes("cancelled") ? "yellow" : "red",
          title: t("Engines.ManagedAddon.InstallFailed", "Could not install {{name}}", { name }),
          message: String(error),
        });
      } finally {
        setBusy(null);
        await refresh();
      }
    },
    [existingId, refresh, setEngines, t],
  );

  const remove = useCallback(
    async (status: ManagedAddonStatus) => {
      const name = status.installation.name;
      try {
        resultValue(await commands.removeManagedAddon(await getEnginesDir(), status.addon));
        setEngines(async (previous) =>
          (await previous).filter(
            (engine) => !(engine.type === "local" && isManagedAddon(engine, status.addon)),
          ),
        );
        await commands.clearProgress(managedAddonProgressId(status.addon));
        notifications.show({
          color: "green",
          message: t("Engines.ManagedAddon.Removed", "{{name}} was removed.", { name }),
        });
      } catch (error) {
        notifications.show({
          color: "red",
          title: t("Engines.ManagedAddon.RemoveFailed", "Could not remove {{name}}", { name }),
          message: String(error),
        });
      } finally {
        await refresh();
      }
    },
    [refresh, setEngines, t],
  );

  if (statuses.length === 0) return null;

  return (
    <Stack gap="xs">
      <Divider />
      <Text fw="bold" size="sm">
        {t("Engines.ManagedAddon.Title", "Optional improvements")}
      </Text>
      <Text size="xs" c="dimmed">
        {t(
          "Engines.ManagedAddon.Hint",
          "More realistic models that use the same Maia installation. They are only downloaded if you ask for them. For now you can choose them as a bot's engine; the twins will use them soon.",
        )}
      </Text>
      {statuses.map((status) => {
        const installation = status.installation;
        const registered = (allEngines ?? []).some(
          (engine) => engine.type === "local" && isManagedAddon(engine, status.addon),
        );
        const ready = status.installed && registered;
        return (
          <Stack key={status.addon} gap={4}>
            <Group justify="space-between" wrap="nowrap">
              <Text size="sm" fw={600}>
                {texts[status.addon].title}
              </Text>
              {ready && <Badge color="green">{t("Common.Installed")}</Badge>}
            </Group>
            <Text size="xs" c="dimmed">
              {texts[status.addon].description}
            </Text>
            <Text size="xs" c="dimmed">
              {t("Engines.ManagedMaia.Size", { size: installation.installedSizeMb })} ·{" "}
              {installation.weightsLicense === installation.license
                ? installation.license
                : t("Engines.ManagedAddon.Licenses", "Code {{code}} · weights {{weights}}", {
                    code: installation.license,
                    weights: installation.weightsLicense,
                  })}
              {installation.attribution && ` · ${installation.attribution}`}
            </Text>
            <Group gap="xs">
              <Anchor href={installation.sourceUrl} target="_blank" rel="noreferrer" size="xs">
                {t("Engines.ManagedMaia.Source")}
              </Anchor>
              <Anchor href={installation.modelUrl} target="_blank" rel="noreferrer" size="xs">
                {t("Engines.ManagedMaia.Model")}
              </Anchor>
            </Group>
            {status.installed && !registered ? (
              <Button size="xs" variant="light" onClick={() => void register(installation)}>
                {t("Common.Add")}
              </Button>
            ) : (
              <ProgressButton
                id={managedAddonProgressId(status.addon)}
                initInstalled={ready && busy !== status.addon}
                redoable={!ready}
                disabled={busy !== null && busy !== status.addon}
                labels={{
                  completed: t("Common.Installed"),
                  action: t("Common.Install"),
                  inProgress: t("Engines.ManagedAddon.Installing", "Downloading…"),
                  finalizing: t("Engines.ManagedMaia.Verifying"),
                }}
                finalizingAt={80}
                onClick={() => void install(status)}
                onCancel={() =>
                  void commands.cancelManagedMaiaInstall(managedAddonProgressId(status.addon))
                }
                inProgress={busy === status.addon}
                setInProgress={(value) => setBusy(value ? status.addon : null)}
              />
            )}
            {ready && (
              <Button
                variant="subtle"
                color="red"
                size="xs"
                disabled={busy !== null}
                onClick={() => void remove(status)}
              >
                {t("Engines.ManagedAddon.Remove", "Remove")}
              </Button>
            )}
          </Stack>
        );
      })}
    </Stack>
  );
}
