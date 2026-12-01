// Publica perfiles locales para la pestaña OMI y atiende su pedido de edición. La vista recibe snapshots ya leídos:
// nunca toca el disco ni abre un diálogo desde el render.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { parseProfileSelection, type ProfileModelId } from "../harness/model-profiles.ts";
import { editLocalProfiles } from "./development-profile-editor.ts";
import { profileSelectionWasPinned } from "./development-profile-routing.ts";
import { profileWork, type DevelopmentProfiles } from "./development-profile-selection.ts";
import type { DevelopmentSession } from "./development-session.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, PROFILE_REFRESH_EVENT, clearProfileView, storeProfileView } from "./development-profile-view.ts";
import { canAsk, askQuestions } from "./questions/ask.ts";

const sessionFileOf = (event: unknown): string | undefined => event && typeof event === "object" && "sessionFile" in event && typeof event.sessionFile === "string" ? event.sessionFile : undefined;

/** Sólo modelos físicos que el formato local de perfiles admite. */
function catalogModels(ctx: ExtensionContext): ProfileModelId[] {
	const models = new Map<string, ProfileModelId>();
	for (const { provider, id, api } of ctx.modelRegistry.getAvailable()) {
		if (api === "pi-virtual") continue;
		try { parseProfileSelection({ name: "x", models: { classify: { provider, id } } }); models.set(`${provider}/${id}`, { provider, id }); }
		catch { /* No se ofrece un identificador que no cabe en el catálogo local. */ }
	}
	return [...models.values()];
}

export class DevelopmentProfileState {
	private generation = 0;
	private context: ExtensionContext | undefined;
	private readonly unsubscribes: (() => void)[] = [];
	private editing = false;
	private readonly pi: ExtensionAPI;
	private readonly session: DevelopmentSession;
	private readonly profiles: DevelopmentProfiles;
	private readonly background: (work: Promise<void>) => void;
	constructor(pi: ExtensionAPI, session: DevelopmentSession, profiles: DevelopmentProfiles, background: (work: Promise<void>) => void) {
		this.pi = pi; this.session = session; this.profiles = profiles; this.background = background;
	}
	/** Registra el pedido del editor una vez por runtime y publica el snapshot de la sesión actual. */
	observe(ctx: ExtensionContext): void {
		this.context = ctx;
		if (!this.unsubscribes.length) {
			const edit = this.pi.events.on?.(PROFILE_EDIT_EVENT, (event: unknown) => {
				const context = this.context, file = context?.sessionManager.getSessionFile();
				if (context && file && sessionFileOf(event) === file) this.requestEdit(context);
			});
			const refresh = this.pi.events.on?.(PROFILE_REFRESH_EVENT, (event: unknown) => {
				const context = this.context, file = context?.sessionManager.getSessionFile();
				if (context && file && sessionFileOf(event) === file) this.update(context);
			});
			if (edit) this.unsubscribes.push(edit); if (refresh) this.unsubscribes.push(refresh);
		}
		this.update(ctx);
	}
	shutdown(): void { for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe(); this.context = undefined; this.generation++; this.editing = false; }
	/** En segundo plano: un problema local no debe interrumpir la restauración o el cambio de árbol. */
	update(ctx: ExtensionContext): void {
		const file = ctx.sessionManager.getSessionFile();
		// Al cambiar de árbol o pedir una recarga, el snapshot previo puede pertenecer a otro trabajo.
		// Se invalida antes de esperar I/O para que la vista nunca lo presente como vigente.
		if (file) {
			clearProfileView(file);
			void Promise.resolve(this.pi.events.emit(PROFILE_EVENT, { sessionFile: file })).catch(() => {});
		}
		this.background(this.publish(ctx));
	}
	private async publish(ctx: ExtensionContext): Promise<void> {
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		const generation = ++this.generation, state = this.session.state;
		const current = () => generation === this.generation && !this.session.lifecycle.signal.aborted && ctx.sessionManager.getSessionFile() === file && this.session.state?.id === state?.id;
		try {
			const catalog = await this.profiles.readCatalog();
			const selection = state ? await this.profiles.readSelection(await profileWork(state.checkout.commonDir, state.source)) : undefined;
			if (state && selection === undefined && profileSelectionWasPinned(ctx, state.id)) throw new Error("Falta el perfil fijado de este trabajo; no se muestra como un trabajo legado.");
			const work = state ? { selection } : undefined;
			if (!current()) return;
			storeProfileView(file, { catalog, next: this.profiles.pendingName(file), work });
			void Promise.resolve(this.pi.events.emit(PROFILE_EVENT, { sessionFile: file })).catch(() => {});
		} catch (error) {
			if (current()) {
				const reason = error instanceof Error ? error.message : "falló la lectura";
				clearProfileView(file, reason);
				void Promise.resolve(this.pi.events.emit(PROFILE_EVENT, { sessionFile: file })).catch(() => {});
				ctx.ui.notify(`No se pudieron leer los perfiles locales: ${reason}.`, "warning");
			}
		}
	}
	private requestEdit(ctx: ExtensionContext): void {
		if (this.editing) { ctx.ui.notify("Ya hay una edición de perfiles abierta.", "warning"); return; }
		this.editing = true;
		this.background(this.edit(ctx).finally(() => { this.editing = false; }));
	}
	private async edit(ctx: ExtensionContext): Promise<void> {
		if (!canAsk(ctx)) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Esperá a que termine el turno antes de editar los perfiles.", "warning"); return; }
		const file = ctx.sessionManager.getSessionFile();
		if (!file) return;
		try {
			const result = await editLocalProfiles({ profiles: this.profiles, sessionFile: file, models: () => catalogModels(ctx), ask: (batch) => askQuestions(ctx, batch, { signal: this.session.lifecycle.signal }) });
			if (result === "saved") { this.update(ctx); ctx.ui.notify("Perfiles locales guardados. Los trabajos ya iniciados conservan su perfil fijado.", "info"); }
			else if (result === "cancelled") ctx.ui.notify("Perfiles locales cancelados: no se guardó nada.", "info");
		} catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "No se pudieron guardar los perfiles locales.", "warning"); }
	}
}
