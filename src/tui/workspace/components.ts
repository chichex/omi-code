import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, matchesKey, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { surface } from "./presentation.ts";
export { CompactTranscript } from "./tool-output.ts";

export class Lines implements Component {
	private lines: (width: number) => readonly string[];
	private mouse: ((event: TuiMouseEvent) => TuiMouseEventResult | undefined) | undefined;
	constructor(lines: (width: number) => readonly string[], mouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined) { this.lines = lines; this.mouse = mouse; }
	render(width: number): readonly string[] { return this.lines(width); }
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined { return this.mouse?.(event); }
	invalidate(): void {}
}

export class PaintedDocument extends Container {
	private theme: () => Theme;
	private minimumHeight: (width: number) => number;
	constructor(document: Component, theme: () => Theme, minimumHeight: (width: number) => number) { super(); this.theme = theme; this.minimumHeight = minimumHeight; this.addChild(document); }
	override render(width: number): string[] {
		// Pi cachea el render de un Container y lo devuelve en el frame siguiente: rellenar sobre una copia.
		const lines = [...super.render(width)];
		while (lines.length < this.minimumHeight(width)) lines.push("");
		return lines.map((line) => surface(this.theme(), line, width));
	}
}

export class ReadView implements Component {
	capturesViewportInput = true;
	offset = 0;
	private getLines: (width: number) => string[];
	private input: (data: string) => boolean;
	private redraw: () => void;
	private height: () => number;
	/** Cuántas filas de arriba quedan fijas mientras el resto se desplaza (título, controles y contexto de lo que se mira). */
	private pinned: (() => number) | undefined;
	constructor(getLines: (width: number) => string[], input: (data: string) => boolean, redraw: () => void, height: () => number, pinned?: () => number) { this.getLines = getLines; this.input = input; this.redraw = redraw; this.height = height; this.pinned = pinned; }
	handleInput(data: string): void {
		if (this.input(data)) return;
		if (matchesKey(data, "up")) this.offset = Math.max(0, this.offset - 1);
		else if (matchesKey(data, "down")) this.offset++;
		else if (matchesKey(data, "pageUp")) this.offset = Math.max(0, this.offset - this.page());
		else if (matchesKey(data, "pageDown")) this.offset += this.page();
		else if (matchesKey(data, "home")) this.offset = 0;
		this.redraw();
	}
	/** Una página son 10 líneas, salvo que el cuerpo (la altura sin las filas fijas) sea más chico: así PgDn no saltea líneas sin mostrarlas. */
	private page(): number {
		const height = Math.max(1, this.height()); const pin = Math.max(0, Math.min(Math.floor(this.pinned?.() ?? 0), height - 1));
		return Math.min(10, height - pin);
	}
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined { if (event.type === "wheel") { this.offset = Math.max(0, this.offset + (event.wheelDelta ?? 0)); this.redraw(); return { handled: true }; } return undefined; }
	/** Las filas fijas ceden: siempre queda al menos una fila de cuerpo, y nunca se fija más de lo que hay. */
	render(width: number): string[] {
		const lines = this.getLines(width); const height = Math.max(1, this.height());
		const pin = Math.max(0, Math.min(Math.floor(this.pinned?.() ?? 0), height - 1, lines.length)); const body = height - pin;
		this.offset = Math.min(this.offset, Math.max(0, lines.length - pin - body));
		return [...lines.slice(0, pin), ...lines.slice(pin + this.offset, pin + this.offset + body)];
	}
	invalidate(): void {}
}
