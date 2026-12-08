// Desde la Fase 1 de #133 vive en flow/loadout.ts; esto lo conserva para el harness viejo con su entrada de siempre.
import type { Args, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HeldLoadout as FlowHeldLoadout } from "./flow/loadout.ts";

export const LOADOUT_ENTRY = "omi-development-loadout";
export class HeldLoadout extends FlowHeldLoadout {
	constructor(pi: Pick<ExtensionAPI, "appendEntry" | "getActiveTools" | "setActiveTools">, flags: Pick<Args, "tools" | "noTools" | "noBuiltinTools">) { super(pi, flags, LOADOUT_ENTRY); }
}
