// Revisión dedicada: el cuerpo puede crecer, las decisiones nunca se desplazan con él.
import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { matchesKey, visibleWidth, wrapTextWithAnsi, type Component, type TUI, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { modalBodyRows, modalHint, modalLines } from "./workspace/presentation.ts";
import { approvalLineText, commandDisplayLines, type ApprovalDocument, type ApprovalLine } from "./development-approval.ts";

// wrapTextWithAnsi hace word-wrap y recorta bordes: sirve para prosa, no para comandos.
function reviewRows(lines: ApprovalLine[], width: number): ApprovalLine[] {
	return lines.flatMap((l) => (l.kind === "command" ? commandDisplayLines(l.text, width) : wrapTextWithAnsi(approvalLineText(l), width)).map((text) => ({ kind: l.kind, text })));
}
export function reviewLines(lines: ApprovalLine[], width: number): string[] { return reviewRows(lines, width).map((l) => l.text); }
interface ReviewOptions {
	document: ApprovalDocument;
	theme: () => Theme;
	rows: () => number;
	redraw: () => void;
	done: (approved: boolean) => void;
}
/** Desde esta altura el pie gasta una fila en decir qué falta leer; por debajo, sólo el subtítulo lleva el conteo. */
const NOTICE_MIN_ROWS = 18;
export class ApprovalReview implements Component {
	readonly capturesViewportInput = true;
	private section = 0;
	private offset = 0;
	private lastOffset = 0;
	private pageSize = 1;
	private closed = false;
	private selectedAction: number | undefined;
	private readable = false;
	/** Secciones cuyo final ya se mostró. Es un aviso para quien revisa: no condiciona aprobar, volver ni ningún atajo. */
	private readonly seen = new Set<number>();
	private options: ReviewOptions;
	private cache: { width: number; section: number; lines: ApprovalLine[] } | undefined;
	constructor(options: ReviewOptions) { this.options = options; }
	render(width: number): string[] {
		const { document, rows } = this.options; const theme = this.options.theme();
		const section = document.sections[this.section]!;
		// Evitar cortar grafemas en panes que ya no permiten inspeccionar el contenido.
		this.readable = width >= 32 && rows() >= 14;
		if (!this.readable) return modalLines(theme, "Revisión pausada", [], width, { subtitle: "Ampliá el terminal (mín. 36×14).", footer: ["Esc volver sin aprobar"] }).slice(0, Math.max(1, rows()));
		const inner = width - 4;
		if (!this.cache || this.cache.width !== inner || this.cache.section !== this.section) this.cache = { width: inner, section: this.section, lines: reviewRows(section.lines, inner) };
		const lines = this.cache.lines;
		const actions = ["Aprobar", "Volver sin aprobar"].map((label, index) => this.selectedAction === index ? theme.style(`› ${label}`, { fg: "accent", bold: true }) : theme.fg("muted", label)).join(" · ");
		const total = document.sections.length;
		// Con altura de sobra, una fila dice qué falta leer; si no, el subtítulo lleva el conteo y no se gasta espacio de lectura. Constante por altura: el cuerpo no salta al terminar de leer.
		const showNotice = rows() >= NOTICE_MIN_ROWS;
		const hints = [width < 70 ? modalHint(theme, "Tab/⇧Tab · Enter · Ctrl+S · Esc", "")
			: modalHint(theme, "Ctrl+S", "aprobar") + " · " + modalHint(theme, "Esc", "volver") + " · Tab/⇧Tab elegir · Enter confirmar",
			modalHint(theme, "←→", "secciones") + " · " + modalHint(theme, "↑↓", "scroll") + (width < 70 ? "" : " · PgUp/PgDn · Home/End · 1–9 ir")];
		this.pageSize = modalBodyRows(rows(), (showNotice ? 1 : 0) + 1 + hints.length); this.lastOffset = Math.max(0, lines.length - this.pageSize); this.offset = Math.min(this.offset, this.lastOffset);
		// Marcar la sección antes de armar el aviso: el pie y el subtítulo cuentan lo mismo en el mismo cuadro.
		if (this.offset >= this.lastOffset) this.seen.add(this.section);
		const footer = [...(showNotice ? [this.readNotice(theme, inner)] : []), actions, ...hints];
		const position = `${this.offset + 1}–${Math.min(lines.length, this.offset + this.pageSize)}/${lines.length}`;
		return modalLines(theme, document.title, lines.slice(this.offset, this.offset + this.pageSize).map((l) => l.kind === "heading" ? theme.style(l.text, { fg: "accent", bold: true }) : theme.fg(l.kind === "command" ? "toolOutput" : "text", l.text)), width,
			{ color: "accent", subtitle: `${this.section + 1}/${total} ${section.title} · ${position} · Leído ${this.seen.size}/${total}`, footer });
	}
	/** Una fila: qué secciones faltan por ver. Si la lista no entra en el ancho, nombra las primeras y dice cuántas más faltan (nunca un nombre cortado ni una lista que parezca completa). Informa; no condiciona aprobar ni volver. */
	private readNotice(theme: Theme, width: number): string {
		const { sections } = this.options.document; const missing = sections.filter((_, index) => !this.seen.has(index)).map((item) => item.title);
		if (!missing.length) return theme.fg("success", "✓ Todo leído");
		const list = (shown: number) => `△ Falta leer: ${missing.slice(0, shown).join(", ")}${shown < missing.length ? ` +${missing.length - shown} más` : ""}`;
		let shown = missing.length; while (shown > 1 && visibleWidth(list(shown)) > width) shown--;
		return theme.fg("warning", visibleWidth(list(shown)) <= width ? list(shown) : `△ Faltan ${missing.length} de ${sections.length} secciones`);
	}
	handleInput(data: string): void {
		if (this.closed) return;
		if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "ctrl+d")) { this.finish(false); return; }
		if (matchesKey(data, "ctrl+s")) { if (this.canApprove) this.finish(true); return; }
		if (matchesKey(data, "return")) { if (this.selectedAction === 1) this.finish(false); else if (this.selectedAction === 0 && this.canApprove) this.finish(true); return; }
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			if (!this.canApprove) return;
			this.selectedAction = this.selectedAction === undefined ? (matchesKey(data, "tab") ? 0 : 1) : 1 - this.selectedAction;
			this.options.redraw(); return;
		}
		if (matchesKey(data, "right")) this.select(this.section + 1);
		else if (matchesKey(data, "left")) this.select(this.section - 1);
		else if (/^[1-9]$/.test(data)) this.select(Number(data) - 1);
		else if (matchesKey(data, "up")) this.move(-1);
		else if (matchesKey(data, "down")) this.move(1);
		else if (matchesKey(data, "pageUp")) this.move(-this.pageSize);
		else if (matchesKey(data, "pageDown")) this.move(this.pageSize);
		else if (matchesKey(data, "home")) this.move(-this.lastOffset);
		else if (matchesKey(data, "end")) this.move(this.lastOffset);
	}
	private get canApprove(): boolean { return this.readable && this.options.rows() >= 14; }
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel") return;
		this.move(event.wheelDelta ?? 0); return { handled: true };
	}
	private select(index: number): void { this.section = (index + this.options.document.sections.length) % this.options.document.sections.length; this.offset = 0; this.invalidate(); this.options.redraw(); }
	private move(delta: number): void { this.offset = Math.max(0, Math.min(this.lastOffset, this.offset + delta)); this.options.redraw(); }
	private finish(value: boolean): void { if (!this.closed) { this.closed = true; this.options.done(value); } }
	invalidate(): void { this.cache = undefined; }
	dispose(): void { this.finish(false); }
}

export async function showApprovalReview(ctx: ExtensionContext, document: ApprovalDocument, signal: AbortSignal): Promise<boolean> {
	if (signal.aborted) return false;
	let tui: TUI | undefined; let cancel: (() => void) | undefined;
	try {
		const approved = await ctx.ui.custom<boolean | undefined>((ui, theme, _keys, done) => {
			tui = ui;
			const review = new ApprovalReview({ document, theme: () => ctx.ui.theme ?? theme, rows: () => ui.terminal.rows,
				redraw: () => ui.requestRender(), done: (value) => done(!signal.aborted && value) });
			cancel = () => review.dispose();
			signal.addEventListener("abort", cancel, { once: true });
			if (signal.aborted) cancel();
			return review;
		}, { overlay: true, overlayOptions: () => ({ width: Math.max(1, Math.min(112, Math.floor((tui?.terminal.columns ?? 80) * .9))), maxHeight: "90%", anchor: "center" }),
			blocked: { kind: "permission", message: document.title } });
		return approved === true && !signal.aborted;
	} finally { if (cancel) signal.removeEventListener("abort", cancel); }
}
