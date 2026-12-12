// Perfiles de modelos: la tabla (OMI › p, /omi-model, Ctrl L) y el Orquestador como modelo del chat.
// Se muestran las filas de lo que OMI Flow ya corre: el Orquestador, la Exploración de `disambiguation` (Fase 4), el Planificador de `plan` con un lente por fila y su
// verificador (Fase 5, `plan · <lens>` y `plan · verificador`), el Implementador (Fase 1 de #133), un lente por fila de `pr` (Fase 3, `pr · <lens>`) y su verificador
// (`pr · verificador`, #150). Lo elegido en las demás filas queda guardado para los steps que las vuelvan a usar. No lee la KB ni registra comandos: la
// pestaña OMI pide la tabla por el bus y esta extensión le publica lo que leyó.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import type { Io } from "../../cli/io.ts";
import { EXPLORER_ROW, IMPLEMENTER_ROW, ORCHESTRATOR_ROW, PLAN_LENS_ROWS, PLAN_VERIFIER_ROW, PLANNER_ROW, PR_LENS_ROWS, PR_VERIFIER_ROW } from "../../profiles/catalog.ts";
import { localProfiles, type LocalProfiles } from "../../profiles/store.ts";
import { NO_HOLDER, sessionChat, type ChatHolder } from "./chat.ts";
import { ProfileState } from "./state.ts";

export interface ProfilesDeps {
	profiles?: LocalProfiles;
	/** Dónde corren las lecturas y la tabla, que no frenan el arranque. Por defecto, sueltas y sin errores sin atender. */
	background?: (work: Promise<void>) => void;
	/** Mientras OMI Flow tiene puesto el modelo del Implementador, el Orquestador no lo pisa. */
	holder?: ChatHolder;
}

export function profilesExtension(io: Io, args: readonly string[], deps: ProfilesDeps = {}): InlineExtension {
	const profiles = deps.profiles ?? localProfiles(io.homeDir);
	return { name: "omi-profiles", factory: async (pi: ExtensionAPI) => {
		const background = deps.background ?? ((work: Promise<void>) => { void work.catch(() => {}); });
		// Pi lee sus rutas al importarse: se importa al cargar la extensión, no con el módulo.
		const cli = (await import("@earendil-works/pi-coding-agent")).parseArgs([...args]);
		const state = new ProfileState(pi, { rows: [ORCHESTRATOR_ROW, EXPLORER_ROW, PLANNER_ROW, ...PLAN_LENS_ROWS, PLAN_VERIFIER_ROW, IMPLEMENTER_ROW, ...PR_LENS_ROWS, PR_VERIFIER_ROW] }, profiles, background);
		const chat = sessionChat(pi, deps.holder ?? NO_HOLDER, profiles, { launchModel: cli.model });
		state.onSaved = (ctx) => chat.apply(ctx, "saved");
		pi.on("session_start", async (event, ctx) => {
			state.observe(ctx);
			await chat.apply(ctx, ["new", "resume", "fork"].includes(event.reason) ? "session" : "start");
		});
		pi.on("session_tree", async (_event, ctx) => { state.observe(ctx); await chat.apply(ctx, "tree"); });
		pi.on("session_shutdown", () => { state.shutdown(); });
	} };
}
