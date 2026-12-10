// El panel que toma la pantalla mientras el flujo corre (#145). Antes el editor seguía abierto: parecía que se podían pedir
// otras cosas, y lo escrito se anotaba como indicación sin que se notara. Va en la pila de diálogos de Pi, en lugar del
// editor y con el foco: no se escribe en el chat, no corren comandos y el workspace no abre otras vistas. Sólo responden
// Esc (pausa el flujo) y c (una indicación). El chat de arriba se sigue viendo.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import { terminalSafe } from "../../flow/terminal.ts";

/** Lo que corre. implementing: el turno es del Implementador; si no, OMI corre `work` por su cuenta. since: desde cuándo
 * (Date.now), aunque el panel se haya bajado por una pregunta en el medio. */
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
		? [`${frame} Implementador trabajando · Flow #${view.issue}${view.attempt ? ` · ${view.attempt}` : ""} · ${time}`]
		: [`${frame} Analizando · Flow #${view.issue} · ${view.step}${view.work ? "" : ` · ${time}`}`, ...(view.work ? [`  ${terminalSafe(view.work).replace(/\s+/g, " ")} · ${time}`] : [])];
	return [theme.fg("accent", lines[0]!), ...lines.slice(1).map((line) => theme.fg("text", line)), theme.fg("dim", "  Esc pausa · c comenta")]
		.map((line) => truncateToWidth(line, Math.max(0, width), "…"));
}

interface Shown { ctx: ExtensionContext; done: () => void; tui?: TUI; timer?: ReturnType<typeof setInterval> }

/** Abre, actualiza y baja el panel según lo que corre. Un solo panel por sesión. */
export class FlowBusy {
	private shown: Shown | undefined;
	private view: BusyView | undefined;
	private readonly keys: BusyKeys;
	private readonly now: () => number;
	constructor(keys: BusyKeys, now: () => number = Date.now) { this.keys = keys; this.now = now; }

	get showing(): boolean { return this.shown !== undefined; }

	/** view undefined: no corre nada que tome la pantalla (pausado, terminado, o OMI le pregunta algo a la persona). */
	sync(ctx: ExtensionContext, view: BusyView | undefined): void {
		this.view = view;
		if (!view) { this.close(); return; }
		if (this.shown) { this.shown.ctx = ctx; this.shown.tui?.requestRender(); return; }
		// RPC, JSON y print no tienen editor que tapar.
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		const shown: Shown = this.shown = { ctx, done: () => {} };
		void ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
			shown.done = () => done(); shown.tui = tui;
			// Se bajó antes de llegar a armarse.
			if (this.shown !== shown) queueMicrotask(done);
			else { shown.timer = setInterval(() => tui.requestRender(), FRAME_MS); shown.timer.unref?.(); }
			return this.panel(theme, shown);
		}).catch(() => {}).finally(() => this.forget(shown));
	}

	close(): void {
		const shown = this.shown;
		if (!shown) return;
		this.forget(shown);
		shown.done();
	}

	private forget(shown: Shown): void {
		if (shown.timer) clearInterval(shown.timer);
		delete shown.timer;
		if (this.shown === shown) this.shown = undefined;
	}

	private panel(theme: Theme, shown: Shown): Component & { dispose(): void } {
		return {
			render: (width) => this.view ? busyLines(theme, this.view, this.now() - this.view.since, this.now(), width) : [],
			handleInput: (data) => {
				if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) this.keys.pause(shown.ctx);
				else if (data === "c" || data === "C" || matchesKey(data, "c")) this.keys.comment(shown.ctx);
				// Cualquier otra tecla no hace nada: el flujo tiene la pantalla.
			},
			invalidate: () => {},
			// Pi descarta los diálogos al cambiar de sesión o recargar, sin llamar a done.
			dispose: () => this.forget(shown),
		};
	}
}
