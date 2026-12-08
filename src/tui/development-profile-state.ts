// Publica perfiles locales para la pestaña OMI y atiende su pedido de edición. La vista recibe snapshots ya leídos:
// nunca toca el disco ni abre un diálogo desde el render. No conoce al harness: quien la arma dice qué trabajo hay
// (si hay uno) y qué filas se muestran.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { TUI } from "@earendil-works/pi-tui";
import { isProfileModelId, type ProfileRowDef } from "../harness/model-profiles.ts";
import { editLocalProfiles } from "./development-profile-editor.ts";
import { profileSelectionWasPinned } from "./development-profile-routing.ts";
import { profileWork, type DevelopmentProfiles } from "./development-profile-selection.ts";
import { SESSION_PROFILE_ENTRY, resolveSessionProfile, sessionProfileName } from "./development-profile-session.ts";
import { PROFILE_EDIT_EVENT, PROFILE_EVENT, PROFILE_FAVORITES_EVENT, PROFILE_REFRESH_EVENT, clearProfileView, profileEventMatches, profileFavorites, storeProfileView } from "./development-profile-view.ts";
import { canAsk } from "./questions/ask.ts";
import { OmiProfilesTable, type ProfilesTableResult } from "./workspace/profiles-table.ts";

const sessionFileOf = (event: unknown): string | undefined => event && typeof event === "object" && "sessionFile" in event && typeof event.sessionFile === "string" ? event.sessionFile : undefined;

/** Sólo modelos físicos que el formato local de perfiles admite, una vez cada uno. */
export function catalogModels(ctx: Pick<ExtensionContext, "modelRegistry">): Model<Api>[] {
	const models = new Map<string, Model<Api>>();
	for (const model of ctx.modelRegistry.getAvailable()) {
		if (model.api !== "pi-virtual" && isProfileModelId(model.provider, model.id)) models.set(`${model.provider}/${model.id}`, model);
	}
	return [...models.values()];
}

/** Un trabajo con perfil fijado: su identidad y dónde se guardó la captura. */
export interface ProfileWork { id: string; checkout: { commonDir: string }; source: { number: number; url: string } }
export interface ProfileStateOptions {
	/** El trabajo vigente de la sesión; undefined: no hay ninguno. */
	work: () => ProfileWork | undefined;
	/** Las filas que muestran la subvista y la tabla, en orden. */
	rows: readonly ProfileRowDef[];
	/** El aviso al guardar. Por defecto «Perfiles guardados.»; el harness agrega qué pasa con los trabajos ya iniciados. */
	savedNotice?: string;
}

export class DevelopmentProfileState {
	private generation = 0;
	private context: ExtensionContext | undefined;
	private readonly unsubscribes: (() => void)[] = [];
	private editing = false;
	/** Cierra la tabla abierta sin guardar: al apagar la sesión no puede quedar un overlay huérfano. */
	private closeEditor: (() => void) | undefined;
	private readonly pi: ExtensionAPI;
	private readonly options: ProfileStateOptions;
	private readonly profiles: DevelopmentProfiles;
	private readonly background: (work: Promise<void>) => void;
	/** La tabla se cerró con Ctrl+S, con o sin cambios: quien aplica el perfil de la sesión al chat se cuelga de acá. */
	onSaved: ((ctx: ExtensionContext) => void | Promise<void>) | undefined;
	constructor(pi: ExtensionAPI, options: ProfileStateOptions, profiles: DevelopmentProfiles, background: (work: Promise<void>) => void) {
		this.pi = pi; this.options = options; this.profiles = profiles; this.background = background;
	}
	/** Registra el pedido del editor una vez por runtime y publica el snapshot de la sesión actual. */
	observe(ctx: ExtensionContext): void {
		this.context = ctx;
		if (!this.unsubscribes.length) {
			const edit = this.pi.events.on?.(PROFILE_EDIT_EVENT, (event: unknown) => {
				// Una sesión sin archivo también elige su perfil: el modelo del chat sale de ahí.
				const context = this.context, file = context?.sessionManager.getSessionFile();
				if (context && profileEventMatches(event, file)) this.requestEdit(context, profileFavorites(event, file) ?? []);
			});
			const refresh = this.pi.events.on?.(PROFILE_REFRESH_EVENT, (event: unknown) => {
				const context = this.context, file = context?.sessionManager.getSessionFile();
				if (context && file && sessionFileOf(event) === file) this.update(context);
			});
			if (edit) this.unsubscribes.push(edit); if (refresh) this.unsubscribes.push(refresh);
		}
		this.update(ctx);
	}
	shutdown(): void { for (const unsubscribe of this.unsubscribes.splice(0)) unsubscribe(); this.context = undefined; this.generation++; this.editing = false; this.closeEditor?.(); this.closeEditor = undefined; }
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
		// El apagado sube la generación: una lectura que termina después ya no publica.
		const generation = ++this.generation, state = this.options.work();
		const current = () => generation === this.generation && ctx.sessionManager.getSessionFile() === file && this.options.work()?.id === state?.id;
		try {
			const catalog = await this.profiles.readCatalog();
			const selection = state ? await this.profiles.readSelection(await profileWork(state.checkout.commonDir, state.source)) : undefined;
			if (state && selection === undefined && profileSelectionWasPinned(ctx, state.id)) throw new Error("Falta el perfil fijado de este trabajo; no se muestra como un trabajo legado.");
			const work = state ? { selection } : undefined;
			if (!current()) return;
			const explicit = sessionProfileName(ctx), { profile, missing } = resolveSessionProfile(catalog, explicit);
			storeProfileView(file, { catalog, rows: this.options.rows, session: { explicit, effective: profile?.name ?? null, ...(missing === undefined ? {} : { missing }) }, work });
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
	private requestEdit(ctx: ExtensionContext, favorites: readonly string[]): void {
		if (this.editing) { ctx.ui.notify("Ya hay una edición de perfiles abierta.", "warning"); return; }
		this.editing = true;
		this.background(this.edit(ctx, favorites).finally(() => { this.editing = false; }));
	}
	/** La tabla como overlay: modal, así que no se puede dejar un borrador a medias cambiando de pestaña. */
	private table(ctx: ExtensionContext, draft: { catalog: ProfilesTableResult["catalog"]; session: string | null }, favorites: readonly string[]): Promise<ProfilesTableResult | undefined> {
		let tui: TUI | undefined;
		const models = catalogModels(ctx);
		// Quien restringió modelos en la sesión (`--models`, `enabledModels`) elige entre esos, como en el selector de Pi.
		// Sin restricción no hay lista; una restricción que no deja nada elegible sigue siendo una restricción.
		const choices = ctx.scopedModels.length ? models.filter((model) => ctx.scopedModels.some((entry) => entry.model.provider === model.provider && entry.model.id === model.id)) : undefined;
		return ctx.ui.custom<ProfilesTableResult | undefined>((ui, theme, _keys, done) => {
			tui = ui; this.closeEditor = () => done(undefined);
			return new OmiProfilesTable({ ...draft, profileRows: this.options.rows, models, choices, favorites, theme: () => ctx.ui.theme ?? theme, rows: () => ui.terminal.rows, redraw: () => ui.requestRender(), done });
		}, { overlay: true, overlayOptions: () => ({ width: Math.max(1, Math.min(124, Math.floor((tui?.terminal.columns ?? 80) * .94))), maxHeight: "90%", anchor: "center" }) })
			.finally(() => { this.closeEditor = undefined; });
	}
	private async edit(ctx: ExtensionContext, favorites: readonly string[]): Promise<void> {
		if (!canAsk(ctx)) return;
		if (!ctx.isIdle() || ctx.hasPendingMessages()) { ctx.ui.notify("Esperá a que termine el turno antes de editar los perfiles.", "warning"); return; }
		const file = ctx.sessionManager.getSessionFile();
		// La sesión puede apagarse mientras se lee el catálogo: no se abre una tabla sobre una sesión que ya no está.
		const live = () => this.context === ctx;
		try {
			const result = await editLocalProfiles({ profiles: this.profiles, session: () => sessionProfileName(ctx), open: async (draft) => live() ? this.table(ctx, draft, favorites) : undefined,
				selectSession: (name) => { this.pi.appendEntry(SESSION_PROFILE_ENTRY, { profile: name }); } });
			if (!live()) return;
			// Los favoritos son del workspace: se le devuelven aunque la tabla se haya descartado.
			if (result.favorites) void Promise.resolve(this.pi.events.emit(PROFILE_FAVORITES_EVENT, { sessionFile: file ?? null, favorites: result.favorites })).catch(() => {});
			if (result.status === "saved") { this.update(ctx); ctx.ui.notify(this.options.savedNotice ?? "Perfiles guardados.", "info"); }
			else if (result.status === "cancelled") ctx.ui.notify("Perfiles: se descartaron los cambios, no se guardó nada.", "info");
			// Ctrl+S también sin cambios: es pedir que el chat use lo que muestra la tabla, por ejemplo tras un --model.
			if (result.confirmed) await this.onSaved?.(ctx);
		} catch (error) { if (live()) ctx.ui.notify(error instanceof Error ? error.message : "No se pudieron guardar los perfiles locales.", "warning"); }
	}
}
