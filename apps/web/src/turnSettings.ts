import type { RuntimeSettings, Snapshot } from "./types";

export function effectiveSettings(snapshot?: Snapshot | null): RuntimeSettings {
  if (!snapshot) return {};
  const { thread, control } = snapshot;
  const base = thread.runtimeSettings;
  const live = control?.phase === "running" && control.turnId === thread.activeTurnId
    && thread.activitySource !== "external" ? control.overrides : undefined;
  return { ...base, model: base?.model ?? thread.model, ...live };
}
