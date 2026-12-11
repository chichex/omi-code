// El panel que toma la pantalla mientras el flujo corre (#145). Antes el editor seguía abierto: parecía que se podían pedir
// otras cosas, y lo escrito se anotaba como indicación sin que se notara. Va en la pila de diálogos de Pi, en lugar del
// editor y con el foco: no se escribe en el chat, no corren comandos y el workspace no abre otras vistas. Sólo responden
// Esc (pausa el flujo) y c (una indicación). El chat de arriba se sigue viendo.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { issueTag } from "../../flow/state.ts";
import { terminalSafe } from "../../flow/terminal.ts";
import { FlowStatus } from "./status.ts";

/** Lo que corre. implementing: el turno es del Implementador; si no, OMI corre `work` por su cuenta. since: desde cuándo
 * (Date.now), aunque el panel se haya bajado por una pregunta en el medio. issue 0: el flujo todavía no tiene issue. */
export interface BusyView { issue: number; step: string; implementing: boolean; work?: string; attempt?: string; since: number }
export interface BusyKeys { pause(ctx: ExtensionContext): void; comment(ctx: ExtensionContext): void }

const FRAMES = ["◐", "◓", "◑", "◒"];
const FRAME_MS = 120;

/** m:ss, o h:mm:ss pasada la hora: la espera del CI puede ser larga. */
export function clock(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, pad = (n: number) => String(n).padStart(2, "0");
	return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
}

/** Las líneas del panel. elapsed: desde que empezó lo que corre ahora. */
export function busyLines(theme: Theme, view: BusyView, elapsed: number, now: number, width: number): string[] {
	const frame = FRAMES[Math.floor(now / FRAME_MS) % FRAMES.length]!, time = clock(elapsed);
	const lines = view.implementing
		? [`${frame} Implementador trabajando · Flow ${issueTag(view.issue)}${view.attempt ? ` · ${view.attempt}` : ""} · ${time}`]
		: [`${frame} Analizando · Flow ${issueTag(view.issue)} · ${view.step}${view.work ? "" : ` · ${time}`}`, ...(view.work ? [`  ${terminalSafe(view.work).replace(/\s+/g, " ")} · ${time}`] : [])];
	return [theme.fg("accent", lines[0]!), ...lines.slice(1).map((line) => theme.fg("text", line)), theme.fg("dim", "  Esc pausa · c comenta")]
		.map((line) => truncateToWidth(line, Math.max(0, width), "…"));
}

/** Lo que ve rex (OSC 7501) mientras el panel está arriba: lo mismo que el panel, en una línea (#153). */
export function busyStatus(view: BusyView): string {
	const work = view.work ? terminalSafe(view.work).replace(/\s+/g, " ").trim() : "";
	return `Flow ${issueTag(view.issue)} · ${view.implementing ? `Implementador${view.attempt ? ` · ${view.attempt}` : ""}` : work || view.step}`;
}

/** gone: el panel salió de la pila de diálogos de Pi. closing: ya se pidió bajarlo. */
interface Shown { ctx: ExtensionContext; done: () => void; gone: () => void; closing?: true; tui?: TUI; timer?: ReturnType<typeof setInterval> }

/** Abre, actualiza y baja el panel según lo que corre. Un solo panel por sesión. */
export class FlowBusy {
	private shown: Shown | undefined;
	private view: BusyView | undefined;
	private left: Promise<void> = Promise.resolve();
	private readonly keys: BusyKeys;
	/** Lo que ve la terminal (rex) de OMI: trabajando mientras el panel está arriba, aunque Pi no tenga un turno del modelo (#153). */
	private readonly status = new FlowStatus();
	constructor(keys: BusyKeys) { this.keys = keys; }

	get showing(): boolean { return this.shown !== undefined; }

	/** Se cumple cuando no queda panel en la pila de Pi. Una pregunta tiene que esperarlo: Pi sólo avisa el diálogo de afuera
	 * (`ui_prompt_start`), así que una abierta encima del panel no llega con su título al workspace ni a Herdr. */
	closed(): Promise<void> { return this.left; }

	/** view undefined: no corre nada que tome la pantalla (pausado, terminado, o OMI le pregunta algo a la persona). running: el flujo
	 * sigue corriendo aunque el panel se baje (la pregunta o la pausa con Esc): la terminal (rex) sigue con OMI trabajando y la
	 * pregunta se ve `blocked`. Si volviera a lo de Pi, al cerrarse la pregunta diría `done` hasta que el panel vuelva. */
	sync(ctx: ExtensionContext, view: BusyView | undefined, running = false): void {
		this.view = view;
		if (!view) { this.close(running); return; }
		if (this.shown) { this.shown.ctx = ctx; this.status.update(busyStatus(view)); this.shown.tui?.requestRender(); return; }
		// RPC, JSON y print no tienen editor que tapar.
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		let gone!: () => void;
		this.left = new Promise<void>((resolve) => { gone = resolve; });
		const shown: Shown = this.shown = { ctx, done: () => {}, gone };
		// La promesa de custom se cumple después de que Pi lo saca de su cuenta de diálogos (withUIPrompt): recién ahí se fue.
		void ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
			shown.done = () => done(); shown.tui = tui;
			// Se bajó antes de llegar a armarse.
			if (this.shown !== shown) queueMicrotask(done);
			else {
				shown.timer = setInterval(() => tui.requestRender(), FRAME_MS); shown.timer.unref?.();
				if (this.view) this.status.engage(tui.terminal, busyStatus(this.view));
			}
			return this.panel(theme, shown);
		}).catch(() => {}).finally(() => { this.forget(shown); gone(); });
	}

	close(running = false): void {
		const shown = this.shown;
		if (!shown) { if (!running) this.status.release(); return; }
		shown.closing = true;
		this.forget(shown, running);
		shown.done();
	}

	private forget(shown: Shown, running = false): void {
		if (shown.timer) clearInterval(shown.timer);
		delete shown.timer;
		// La terminal vuelve a lo de Pi sólo con el panel de ahora: el de antes, que Pi suelta tarde, no pisa al que lo reemplazó.
		if (this.shown === shown) { this.shown = undefined; if (!running) this.status.release(); }
	}

	private panel(theme: Theme, shown: Shown): Component & { dispose(): void } {
		return {
			render: (width) => this.view ? busyLines(theme, this.view, Date.now() - this.view.since, Date.now(), width) : [],
			handleInput: (data) => {
				// Ya bajado, no responde: un segundo Esc no pausa dos veces.
				if (this.shown !== shown) return;
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.keys.pause(shown.ctx);
				else if (data === "c" || data === "C" || matchesKey(data, "c")) this.keys.comment(shown.ctx);
				// Cualquier otra tecla no hace nada: el flujo tiene la pantalla.
			},
			invalidate: () => {},
			// Pi descarta los diálogos al cambiar de sesión o recargar sin llamar a done, y su promesa no se cumple nunca. Bajado
			// con done, en cambio, se espera a la promesa: dispose llega antes de que Pi lo saque de su cuenta.
			dispose: () => { this.forget(shown); if (!shown.closing) shown.gone(); },
		};
	}
}
