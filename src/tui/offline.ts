// OMI corre sin GitHub ni red propia: `--offline` o PI_OFFLINE. OMI Flow no arranca y el feedback no se manda.
export const offlineMode = (args: readonly string[], env: Readonly<Record<string, string | undefined>>): boolean => args.includes("--offline") || /^(1|true|yes)$/i.test(env.PI_OFFLINE ?? "");
