// El modelo del Implementador (#133, decisión 8): mientras el agente de `implementation` trabaja, el chat usa la fila
// Implementador del perfil de la sesión; al cerrar o pausar el step vuelve al modelo que tenía. Sin celda, sigue el del chat.
import { clampThinkingLevel } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { IMPLEMENTER_ROW, profileModelKey } from "../../harness/model-profiles.ts";
import type { DevelopmentProfiles } from "../development-profile-selection.ts";
import { resolveSessionProfile, sessionProfileName } from "../development-profile-session.ts";
import type { FlowWorkspaceLink } from "./workspace.ts";

type Thinking = NonNullable<ExtensionContext["thinkingLevel"]>;
export class ImplementerModel {
	private base: { provider: string; id: string; thinking: Thinking } | undefined;
	private readonly pi: ExtensionAPI;
	private readonly profiles: Pick<DevelopmentProfiles, "readCatalog">;
	private readonly link: FlowWorkspaceLink;
	constructor(pi: ExtensionAPI, profiles: Pick<DevelopmentProfiles, "readCatalog">, link: FlowWorkspaceLink) { this.pi = pi; this.profiles = profiles; this.link = link; }

	/** Pone el modelo del Implementador. Devuelve cuál quedó, para el aviso. Un modelo que no está o no entra frena el step. */
	async enter(ctx: ExtensionContext): Promise<string> {
		const { profile } = resolveSessionProfile(await this.profiles.readCatalog(), sessionProfileName(ctx));
		const cell = profile?.models[IMPLEMENTER_ROW.key];
		const current = ctx.model ? profileModelKey(ctx.model) : "sin modelo";
		if (!cell) return `${IMPLEMENTER_ROW.label}: usa el modelo del chat (${current})`;
		const key = profileModelKey(cell), where = `${IMPLEMENTER_ROW.label} del perfil «${profile.name}» (${key})`;
		const model = ctx.modelRegistry.find(cell.provider, cell.id);
		if (!model || model.api === "pi-virtual") throw new Error(`${where} no está disponible en esta máquina. Elegí otro en Perfiles (OMI › p).`);
		if (!ctx.modelRegistry.hasConfiguredAuth(model)) throw new Error(`${where} no tiene autenticación. Usá /login.`);
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens != null && tokens > model.contextWindow) throw new Error(`El contexto de esta sesión no entra en ${key}. Usá /compact y seguí con /omi-flow.`);
		const thinking = cell.thinking ?? profile.orchestrator?.thinking;
		const level = thinking === undefined ? undefined : clampThinkingLevel(model, thinking);
		const same = ctx.model?.provider === model.provider && ctx.model.id === model.id;
		const base = this.base ?? (ctx.model ? { provider: ctx.model.provider, id: ctx.model.id, thinking: ctx.thinkingLevel ?? "off" } : undefined);
		if (!same && !await this.pi.setModel(model)) throw new Error(`${where} no tiene autenticación. Usá /login.`);
		this.base = base; this.link.modelHeld = true;
		if (level !== undefined) this.pi.setThinkingLevel(level);
		return `${IMPLEMENTER_ROW.label}: ${key}${level === undefined ? "" : ` · ${level}`}`;
	}

	/** Devuelve el modelo que tenía el chat antes del step. */
	async leave(ctx: ExtensionContext): Promise<void> {
		const base = this.base;
		this.base = undefined; this.link.modelHeld = false;
		if (!base) return;
		const model = ctx.modelRegistry.find(base.provider, base.id);
		if (model && (ctx.model?.provider !== model.provider || ctx.model.id !== model.id)) await this.pi.setModel(model);
		this.pi.setThinkingLevel(base.thinking);
	}
}
