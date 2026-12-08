// La tabla de perfiles de modelos: una columna por perfil y una fila por cada clave que se muestra, editable sobre un borrador.
// Nada se escribe hasta Ctrl+S; Esc descarta. El modelo y el effort de cada celda se eligen con el selector de
// modelos, que la tabla muestra como un modo propio en vez de apilar otro overlay.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { Input, matchesKey, wrapTextWithAnsi, type Component, type Focusable, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { localReviewModelBlock } from "../../harness/lifecycle-local-review.ts";
import { MAX_PROFILES, addProfile, profileNameProblem, removeProfile, renameProfile, setCell, setDefaultProfile } from "../../harness/model-profile-draft.ts";
import { parseProfileCatalog, profileCell, type ModelProfile, type ProfileCatalog, type ProfileCell, type ProfileRowDef } from "../../harness/model-profiles.ts";
import { OmiModelPicker } from "./model-picker.ts";
import { cellIdentity, gridFirst, gridLayout, gridLegend, gridLines } from "./profiles-grid.ts";
import { MODAL_CHROME_ROWS, modalBodyRows, modalHeight, modalHint, modalLines, text } from "./presentation.ts";

export interface ProfilesTableResult {
	/** `saved`: Ctrl+S con cambios. `unchanged`: se cerró sin tocar nada. `cancelled`: se descartó un borrador. */
	status: "saved" | "unchanged" | "cancelled";
	catalog: ProfileCatalog;
	/** El perfil elegido para esta sesión; null: sigue al predeterminado. */
	session: string | null;
	/** Los favoritos del selector valen aunque la tabla se descarte. */
	favorites: string[];
	/** Se cerró con Ctrl+S, haya o no cambios: la persona pidió que valga lo que ve. */
	confirmed: boolean;
}
export interface ProfilesTableOptions {
	catalog: ProfileCatalog;
	/** Las filas editables, en orden. Las claves que no están se guardan como estaban. */
	profileRows: readonly ProfileRowDef[];
	session: string | null;
	/** Modelos físicos que un perfil puede nombrar: con ellos se avisa si una celda ya no está disponible. */
	models: Model<Api>[];
	/** Los que ofrece el selector si la sesión restringió modelos (`--models`, `enabledModels`). Sin restricción no se pasa:
	 * una lista vacía es una restricción que no dejó nada elegible. */
	choices?: Model<Api>[] | undefined;
	favorites: readonly string[];
	theme: () => Theme;
	rows: () => number;
	redraw: () => void;
	done: (result: ProfilesTableResult) => void;
}
type Tone = "warning" | "error" | "muted";
/** Encabezado, separador y la fila del cursor: menos que eso no es una tabla. */
const MIN_BODY_ROWS = 3;
const same = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

export class OmiProfilesTable implements Component, Focusable {
	focused = true;
	readonly capturesViewportInput = true;
	private options: ProfilesTableOptions;
	private draft: ProfileCatalog;
	private session: string | null;
	private favorites: string[];
	private row = 0;
	private col = 0;
	private first = 0;
	private mode: "grid" | "name" | "picker" = "grid";
	private input = new Input({ prompt: "", placeholder: "Por ejemplo: Rápido", placeholderStyle: (value) => this.options.theme().fg("dim", value) });
	/** El perfil que se renombra; undefined en modo `name`: se crea uno. */
	private renaming: string | undefined;
	private picker: OmiModelPicker | undefined;
	private message: { text: string; tone: Tone } | undefined;
	/** Una segunda pulsación confirma: descartar el borrador o eliminar ese perfil. */
	private armed: "discard" | { remove: string } | undefined;
	private closed = false;

	constructor(options: ProfilesTableOptions) {
		this.options = options; this.draft = options.catalog; this.session = options.session; this.favorites = [...options.favorites];
		// Se abre sobre el perfil que usa la sesión: es el que más probablemente se viene a editar.
		this.col = Math.max(0, options.catalog.profiles.findIndex((profile) => profile.name === (options.session ?? options.catalog.defaultProfile)));
		if (options.session !== null && !options.catalog.profiles.some((profile) => profile.name === options.session)) this.say(`El perfil elegido para esta sesión («${text(options.session)}») ya no existe: elegí otro con u.`);
	}
	private get dirty(): boolean { return !same(this.draft, this.options.catalog) || this.session !== this.options.session; }
	private get profile(): ModelProfile | undefined { return this.draft.profiles[this.col]; }
	private say(message: string, tone: Tone = "warning"): void { this.message = { text: message, tone }; }
	private finish(status: ProfilesTableResult["status"], confirmed = false): void {
		this.closed = true;
		const saved = status === "saved";
		this.options.done({ status, catalog: saved ? this.draft : this.options.catalog, session: saved ? this.session : this.options.session, favorites: this.favorites, confirmed });
	}
	private save(): void {
		if (!this.dirty) { this.finish("unchanged", true); return; }
		try { this.draft = parseProfileCatalog(this.draft); }
		catch (error) { this.say(error instanceof Error ? error.message : "El catálogo no es válido", "error"); return; }
		this.finish("saved", true);
	}
	private get current(): ProfileRowDef { return this.options.profileRows[this.row]!; }
	private openPicker(): void {
		const profile = this.profile, row = this.current;
		if (!profile) { this.say("Creá un perfil con n antes de asignar modelos."); return; }
		const choices = this.options.choices ?? this.options.models;
		if (!choices.length) { this.say(this.options.choices && this.options.models.length ? "Ninguno de los modelos habilitados en esta sesión (--models) está disponible. Relanzá OMI sin esa restricción o usá /login." : "No hay modelos disponibles en esta máquina. Usá /login."); return; }
		const cell = profileCell(profile, row.key);
		this.picker = new OmiModelPicker({
			models: choices, current: cell && this.options.models.find((model) => model.provider === cell.provider && model.id === cell.id),
			// Una celda nueva arranca con el effort del orquestador: es el que heredaba.
			thinking: cell?.thinking ?? profile.orchestrator?.thinking ?? "medium", favorites: this.favorites, contextTokens: null,
			theme: this.options.theme, maxRows: this.options.rows, render: this.options.redraw,
			labels: { title: `${row.label} · ${profile.name}`, reviewTitle: `${row.label} · ${profile.name}`, reviewNote: "Queda en la celda. Ctrl+S en la tabla guarda el perfil.", apply: "usar en la celda" },
			done: (result) => {
				this.favorites = result.favorites;
				if (result.choice) this.draft = setCell(this.draft, profile.name, row.key, { provider: result.choice.model.provider, id: result.choice.model.id, thinking: result.choice.thinking });
				this.picker = undefined; this.mode = "grid"; this.options.redraw();
			},
		});
		this.mode = "picker";
	}
	private startName(renaming?: string): void {
		if (!renaming && this.draft.profiles.length >= MAX_PROFILES) { this.say(`Ya hay ${MAX_PROFILES} perfiles: eliminá uno antes de crear otro.`); return; }
		this.renaming = renaming; this.input.setValue(renaming ?? ""); this.mode = "name";
	}
	private nameInput(data: string): void {
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { this.mode = "grid"; this.message = undefined; return; }
		if (!matchesKey(data, "return")) { this.input.handleInput(data); this.message = undefined; return; }
		const value = this.input.getValue(), problem = profileNameProblem(this.draft, value, this.renaming);
		if (problem) { this.say(problem, "error"); return; }
		const name = value.trim();
		if (this.renaming === undefined) { this.draft = addProfile(this.draft, name); this.col = this.draft.profiles.length - 1; }
		else {
			this.draft = renameProfile(this.draft, this.renaming, name);
			if (this.session === this.renaming) this.session = name;
		}
		this.mode = "grid"; this.message = undefined;
	}
	private gridInput(data: string): void {
		const armed = this.armed, profile = this.profile, row = this.current.key;
		this.armed = undefined; this.message = undefined;
		if (matchesKey(data, "ctrl+s")) { this.save(); return; }
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
			if (!this.dirty) this.finish("unchanged");
			else if (armed === "discard") this.finish("cancelled");
			else { this.armed = "discard"; this.say("Hay cambios sin guardar: Esc de nuevo los descarta, Ctrl+S los guarda."); }
			return;
		}
		const last = Math.max(0, this.draft.profiles.length - 1);
		if (matchesKey(data, "up")) this.row = Math.max(0, this.row - 1);
		else if (matchesKey(data, "down")) this.row = Math.min(this.options.profileRows.length - 1, this.row + 1);
		else if (matchesKey(data, "left")) this.col = Math.max(0, this.col - 1);
		else if (matchesKey(data, "right")) this.col = Math.min(last, this.col + 1);
		else if (matchesKey(data, "home")) this.col = 0;
		else if (matchesKey(data, "end")) this.col = last;
		else if (matchesKey(data, "return")) this.openPicker();
		else if (data === "n") this.startName();
		else if (!profile) { if (["e", "x", "d", "u"].includes(data) || matchesKey(data, "delete") || matchesKey(data, "backspace")) this.say("Todavía no hay perfiles: n crea el primero."); }
		else if (matchesKey(data, "delete") || matchesKey(data, "backspace")) this.draft = setCell(this.draft, profile.name, row, undefined);
		else if (data === "e") this.startName(profile.name);
		else if (data === "d") this.draft = setDefaultProfile(this.draft, this.draft.defaultProfile === profile.name ? null : profile.name);
		else if (data === "u") this.session = this.session === profile.name ? null : profile.name;
		else if (data === "x") {
			if (typeof armed === "object" && armed.remove === profile.name) {
				this.draft = removeProfile(this.draft, profile.name);
				if (this.session === profile.name) this.session = null;
				this.col = Math.min(this.col, Math.max(0, this.draft.profiles.length - 1));
			} else { this.armed = { remove: profile.name }; this.say(`x de nuevo elimina «${text(profile.name)}». Los trabajos ya empezados conservan su perfil.`); }
		}
	}
	handleInput(data: string): void {
		if (this.closed) return;
		// El selector redibuja solo y avisa por `done` cuando termina.
		if (this.mode === "picker" && this.picker) { this.picker.handleInput(data); return; }
		if (this.mode === "name") this.nameInput(data); else this.gridInput(data);
		if (!this.closed) this.options.redraw();
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.mode === "picker" && this.picker && !this.closed ? this.picker.handleMouse(event) : undefined;
	}
	/** Qué vale en la celda del cursor: lo asignado, lo que hereda o un aviso de que no sirve para esa etapa. */
	private detail(theme: Theme): string[] {
		const profile = this.profile, { key: row, label } = this.current;
		if (!profile) return [theme.fg("muted", "n crea el primer perfil. Después, Enter sobre una celda elige su modelo y su effort.")];
		const cell = profileCell(profile, row), inherited: ProfileCell | undefined = cell ?? profile.orchestrator;
		const where = `${text(profile.name)} › ${label}`;
		const value = cell ? cellIdentity(cell) : row === "orchestrator" ? "vacío: usa el modelo del chat" : profile.orchestrator ? `hereda del orquestador (${cellIdentity(profile.orchestrator)})` : "vacío: usa el modelo del chat";
		const lines = [theme.fg("muted", "Celda: ") + `${where} · ${value}`];
		const model = inherited && this.options.models.find((item) => item.provider === inherited.provider && item.id === inherited.id);
		if (inherited && !model) lines.push(theme.fg("warning", row === "orchestrator"
			? `Ese modelo no está disponible en esta máquina: el chat no lo toma${this.options.profileRows.length > 1 ? " y las etapas que lo heredan se frenan" : ""}.`
			: "Ese modelo no está disponible en esta máquina: el trabajo se frena al llegar a esta etapa."));
		else if (row === "reviewLocal" && model) {
			const blocked = localReviewModelBlock({ provider: model.provider, id: model.id, contextWindow: model.contextWindow });
			if (blocked) lines.push(theme.fg("warning", `Review local no puede usar ${text(model.provider)}: elegí otro modelo en esta celda.`));
		}
		return lines;
	}
	private footer(theme: Theme, width: number): string[] {
		if (this.mode === "name") return [modalHint(theme, "Enter", "confirmar") + " · " + modalHint(theme, "Esc", "volver a la tabla")];
		const hint = ([key, label]: readonly [string, string]) => modalHint(theme, key, label);
		const groups: (readonly [string, string])[][] = [
			[["←↑↓→", "mover"], ["Enter", "modelo y effort"], ["Supr", "vaciar"]],
			[["n", "nuevo"], ["e", "renombrar"], ["x", "eliminar"], ["d", "predeterminado"], ["u", "usar en esta sesión"]],
			[["Ctrl+S", "guardar"], ["Esc", this.dirty ? "descartar" : "cerrar"]],
		];
		// El pie nunca le saca la grilla al cuerpo: si no entra completo, queda lo indispensable en una línea.
		const room = modalHeight(this.options.rows()) - MODAL_CHROME_ROWS - MIN_BODY_ROWS + 1;
		const full = width >= 84 ? groups.map((group) => group.map(hint).join(" · ")) : wrapTextWithAnsi(groups.flat().map(hint).join(" · "), Math.max(1, width - 4));
		// Guardar y salir van primero: si el ancho recorta la línea, son los que no se pueden perder.
		return full.length <= room ? full : [[...groups[2]!, groups[0]![1]!].map(hint).join(" · ")];
	}
	render(width: number): string[] {
		if (this.mode === "picker" && this.picker) return this.picker.render(width);
		const theme = this.options.theme(), inner = Math.max(0, width - 4), footer = this.footer(theme, width);
		const count = this.draft.profiles.length;
		this.col = Math.max(0, Math.min(this.col, count - 1));
		const { visible } = gridLayout(this.draft, inner, this.options.profileRows);
		this.first = gridFirst(this.first, this.col, visible, count);
		const grid = gridLines(theme, { catalog: this.draft, rows: this.options.profileRows, session: this.session ?? this.draft.defaultProfile, cursor: this.mode === "grid" ? { row: this.row, col: this.col } : undefined, first: this.first }, inner);
		this.input.focused = this.focused && this.mode === "name";
		const below = this.mode === "name"
			? [theme.fg("muted", this.renaming === undefined ? "Nombre del perfil nuevo:" : `Nuevo nombre de «${text(this.renaming)}»:`), this.input.render(Math.max(1, inner))[0] ?? ""]
			: [...this.detail(theme), theme.fg("dim", gridLegend(this.options.profileRows))];
		const note = this.message ? [theme.fg(this.message.tone, text(this.message.text))] : [];
		const content = [...grid, "", ...below, ...note].flatMap((line, index) => index < grid.length ? [line] : wrapTextWithAnsi(line, Math.max(1, inner)));
		// Con poco alto se conserva la fila del cursor: la grilla empieza en el encabezado y el separador.
		const bodyRows = modalBodyRows(this.options.rows(), footer.length), cursorLine = count ? this.row + 2 : 0;
		const start = content.length <= bodyRows ? 0 : Math.max(0, Math.min(cursorLine - Math.floor(bodyRows / 2), content.length - bodyRows));
		const range = count > visible ? ` · perfiles ${this.first + 1}–${this.first + visible} de ${count}` : "";
		const subtitle = `${count === 1 ? "1 perfil" : `${count} perfiles`} de esta máquina${range} · ${this.dirty ? "● sin guardar" : "sin cambios"}`;
		return modalLines(theme, "Perfiles de modelos", content.slice(start, start + bodyRows), width, { subtitle, footer });
	}
	invalidate(): void { this.input.invalidate(); this.picker?.invalidate(); }
}
