// Perfiles de modelos, sin el harness: la tabla (OMI › p, /omi-model, Ctrl L) y el Orquestador como modelo del chat.
// Hoy sólo se muestra la fila del Orquestador. Lo elegido en las demás filas queda guardado en el catálogo para los
// pasos de OMI Flow que las vuelvan a usar (#133). No lee la KB ni registra comandos: la pestaña OMI pide la tabla
// por el bus y esta extensión le publica lo que leyó.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../cli/io.ts";
import { ORCHESTRATOR_ROW } from "../harness/model-profiles.ts";
import { NO_WORK, sessionChat } from "./development-profile-chat.ts";
import { developmentProfiles, type DevelopmentProfiles } from "./development-profile-selection.ts";
import { DevelopmentProfileState } from "./development-profile-state.ts";

export interface ProfilesDeps {
	profiles?: DevelopmentProfiles;
	/** Dónde corren las lecturas y la tabla, que no frenan el arranque. Por defecto, sueltas y sin errores sin atender. */
	background?: (work: Promise<void>) => void;
}

export function profilesExtension(io: Io, args: readonly string[], deps: ProfilesDeps = {}): InlineExtension {
	const profiles = deps.profiles ?? developmentProfiles(io.homeDir);
	return { name: "omi-profiles", factory: async (pi: ExtensionAPI) => {
		const background = deps.background ?? ((work: Promise<void>) => { void work.catch(() => {}); });
		// Pi lee sus rutas al importarse: se importa al cargar la extensión, no con el módulo.
		const cli = (await import("@earendil-works/pi-coding-agent")).parseArgs([...args]);
		const state = new DevelopmentProfileState(pi, { work: () => undefined, rows: [ORCHESTRATOR_ROW] }, profiles, background);
		const chat = sessionChat(pi, NO_WORK, profiles, { launchModel: cli.model });
		state.onSaved = (ctx) => chat.apply(ctx, "saved");
		pi.on("session_start", async (event, ctx) => {
			state.observe(ctx);
			await chat.apply(ctx, ["new", "resume", "fork"].includes(event.reason) ? "session" : "start");
		});
		pi.on("session_tree", async (_event, ctx) => { state.observe(ctx); await chat.apply(ctx, "tree"); });
		pi.on("session_shutdown", () => { state.shutdown(); });
	} };
}
