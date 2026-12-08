// Perfiles de modelos, sin el harness: la tabla (OMI › p, /omi-model, Ctrl L) y el Orquestador como modelo del chat.
// Se muestran las filas de lo que OMI Flow ya corre: el Orquestador y, desde la Fase 1 de #133, el Implementador. Lo
// elegido en las demás filas queda guardado para los steps que las vuelvan a usar. No lee la KB ni registra comandos: la
// pestaña OMI pide la tabla por el bus y esta extensión le publica lo que leyó.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../cli/io.ts";
import { IMPLEMENTER_ROW, ORCHESTRATOR_ROW } from "../harness/model-profiles.ts";
import { NO_WORK, sessionChat, type ChatWork } from "./development-profile-chat.ts";
import { developmentProfiles, type DevelopmentProfiles } from "./development-profile-selection.ts";
import { DevelopmentProfileState } from "./development-profile-state.ts";

export interface ProfilesDeps {
	profiles?: DevelopmentProfiles;
	/** Dónde corren las lecturas y la tabla, que no frenan el arranque. Por defecto, sueltas y sin errores sin atender. */
	background?: (work: Promise<void>) => void;
	/** Mientras OMI Flow tiene puesto el modelo del Implementador, el Orquestador no lo pisa. */
	work?: ChatWork;
}

export function profilesExtension(io: Io, args: readonly string[], deps: ProfilesDeps = {}): InlineExtension {
	const profiles = deps.profiles ?? developmentProfiles(io.homeDir);
	return { name: "omi-profiles", factory: async (pi: ExtensionAPI) => {
		const background = deps.background ?? ((work: Promise<void>) => { void work.catch(() => {}); });
		// Pi lee sus rutas al importarse: se importa al cargar la extensión, no con el módulo.
		const cli = (await import("@earendil-works/pi-coding-agent")).parseArgs([...args]);
		const state = new DevelopmentProfileState(pi, { work: () => undefined, rows: [ORCHESTRATOR_ROW, IMPLEMENTER_ROW] }, profiles, background);
		const chat = sessionChat(pi, deps.work ?? NO_WORK, profiles, { launchModel: cli.model });
		state.onSaved = (ctx) => chat.apply(ctx, "saved");
		pi.on("session_start", async (event, ctx) => {
			state.observe(ctx);
			await chat.apply(ctx, ["new", "resume", "fork"].includes(event.reason) ? "session" : "start");
		});
		pi.on("session_tree", async (_event, ctx) => { state.observe(ctx); await chat.apply(ctx, "tree"); });
		pi.on("session_shutdown", () => { state.shutdown(); });
	} };
}
