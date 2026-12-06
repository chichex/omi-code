// Presenter de la pestaña OMI, de lo que más pide atención a lo más técnico (#122): primero lo que falta configurar, después
// el estado de cada área (proyecto, Foundations, lifecycle, continuidad) y al final el detalle técnico, que sigue a la vista.
// Foundations y lifecycle se leen como permisos por acción; la continuidad es aparte y nunca concede nada.
// Puro: recibe el pin y la configuración que publicó el harness (otra extensión); la carga y las teclas viven en el controlador.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { configItemLines, type ConfigStatus } from "../../harness/config-doctor.ts";
import { continuityOverviewLines, lifecycleOverviewLines, lifecycleSummary, type LifecycleStageId, type LifecycleStageRow } from "../../harness/lifecycle-overview.ts";
import type { ContinuityMode } from "../../harness/lifecycle-schema.ts";
import type { ConfigSnapshot, ConfigView } from "../development-config-view.ts";
import { foundationsView, type FoundationsPin, type FoundationsView } from "../development-foundations.ts";
import type { EnvironmentStatus } from "./data.ts";
import { surface, text } from "./presentation.ts";
import { age } from "./read-views.ts";
import { mark, permission, SEMANTICS } from "./semantics.ts";

/** `pin`: Foundations fijo de la sesión, si ya se decidió. `config`: lo último que publicó el harness. `session`: hay sesión persistente. */
export interface OmiSnapshot {
	project: string | undefined; services: readonly string[]; environments: readonly EnvironmentStatus[]; error: string | undefined; at: number | undefined; now: number;
	pin: FoundationsPin | undefined; config: ConfigView | undefined; session: boolean;
}
type Tone = Parameters<Theme["fg"]>[0];
const HELP = "r actualizar · f configurar (/omi-foundations) · p/P perfiles · Esc chat";
const TONES: Record<ConfigStatus, Tone> = { ok: "success", falta: "warning", "formato-anterior": "warning", pendiente: "warning", recomendado: "accent", opcional: "dim", invalido: "error", "no-disponible": "muted", postergado: "muted", "no-aplica": "dim" };
const STAGE_NAMES: Record<LifecycleStageId, string> = { review: "Review", fix: "Fix", land: "Land", ship: "Ship" };
const COMMANDS: Record<LifecycleStageId | "entry", string> = { entry: "/omi-work adopt", review: "/omi-work review", fix: "/omi-work fix", land: "/omi-work land", ship: "/omi-work ship" };
const LABEL = 16;

/** Parte cada línea al ancho sin cortar nada: lo partido sigue dos columnas más adentro que su sangría. */
function wrapped(lines: readonly string[], width: number): string[] {
	return lines.flatMap((line) => {
		const indent = line.length - line.trimStart().length, head = " ".repeat(1 + indent), rest = " ".repeat(3 + indent);
		return wrapTextWithAnsi(text(line.trimStart()), Math.max(1, width - rest.length)).map((part, index) => `${index ? rest : head}${part}`);
	});
}
/** Como `wrapped`, pero para una línea que ya trae color: el texto de afuera se limpia antes de pintarlo. */
function hang(value: string, width: number): string[] {
	return wrapTextWithAnsi(value, Math.max(1, width - 3)).map((part, index) => `${index ? "   " : " "}${part}`);
}
/** Etiqueta y valor alineados. En terminales angostas la etiqueta va arriba y el valor debajo: nada se corta. */
function labeled(t: Theme, label: string, value: string, width: number): string[] {
	if (width < 56) return [` ${t.bold(label)}`, ...wrapTextWithAnsi(value, Math.max(1, width - 3)).map((part) => `   ${part}`)];
	const head = LABEL + 2;
	return wrapTextWithAnsi(value, Math.max(1, width - head)).map((part, index) => `${index ? " ".repeat(head) : ` ${t.bold(label.padEnd(LABEL))} `}${part}`);
}
const muted = (t: Theme, value: string): string => t.fg("muted", text(value));

/** Sin pin, el motivo explica qué va a regir. Con pin, su aviso ya lo dice, salvo el formato anterior, que el aviso no nombra. */
function foundations(pin: FoundationsPin | undefined, config: ConfigSnapshot | undefined): FoundationsView | undefined {
	const item = config?.diagnosis.items.find((entry) => entry.id === "foundations");
	const motive = item && item.status !== "ok" && (!pin || item.status === "formato-anterior") ? item.message : null;
	return foundationsView(pin, config ? { reading: config.reading, local: config.local, motive, allowed: config.allowed ?? [] } : undefined);
}
/** Por qué todavía no hay datos de lifecycle, continuidad ni lo que falta. */
function waiting(config: Exclude<ConfigView, { status: "ready" }> | undefined, session: boolean): string {
	if (!session) return "Sin sesión persistente: la configuración no se lee.";
	if (!config) return "Todavía no hay datos: se leen al abrir la sesión. r vuelve a leer.";
	return config.status === "reading" ? "Leyendo la configuración de la KB…" : `No se pudo leer la configuración: ${config.reason}. r vuelve a leer.`;
}
/** `linkSaid`: el vínculo OMI es opcional y la sección Proyecto ya dice que falta; no se repite como si fuera una tarea pendiente. */
function missing(t: Theme, snapshot: ConfigSnapshot, width: number, linkSaid: boolean): string[] {
	const items = snapshot.diagnosis.items.filter((item) => item.status !== "ok" && !(linkSaid && item.id === "omi-project" && item.status === "opcional"));
	if (!items.length) return hang(mark(t, "ok", "Todo configurado."), width);
	return items.flatMap((item) => {
		const [head, ...resolve] = configItemLines(item);
		return [...wrapped([head], width).map((line) => t.fg(TONES[item.status], line)), ...wrapped(resolve, width).map((line) => t.fg("dim", line))];
	});
}

function foundationsLines(t: Theme, view: FoundationsView | undefined, width: number): string[] {
	if (!view) return wrapped(["Todavía no se leyó de la KB: se lee al abrir la sesión."], width);
	const lines = hang(view.current ? mark(t, "ok", "Vigente en esta sesión.") : mark(t, "waiting", "Se fija en esta sesión al empezar un trabajo."), width);
	for (const row of view.policies) lines.push(...labeled(t, row.label, `${permission(t, row.mode)} ${muted(t, `· ${row.text}.`)}`, width));
	lines.push(...hang(muted(t, "Push + PR draft no incluye merge: mergear es Land, con su propio permiso."), width));
	const [head, ...patterns] = view.rules;
	if (head !== undefined) lines.push("", ...wrapped([head], width).map((line) => t.bold(line)), ...wrapped(patterns, width));
	const warn = (symbol: string, value: string) => wrapped([`${symbol} ${value}`], width).map((line) => t.fg("warning", line));
	if (view.notice) lines.push(...warn(SEMANTICS.attention.symbol, `Aviso: ${view.notice}`));
	if (view.motive) lines.push(...warn(SEMANTICS.attention.symbol, `Motivo: ${view.motive}`));
	if (view.latest) lines.push(...warn(SEMANTICS.stale.symbol, view.latest));
	if (view.allowed.length) lines.push("", ...wrapped(["No vuelven a preguntar en este repo, en esta máquina:", ...view.allowed.map((prefix) => `  ${prefix}`), "Quitar: /omi-foundations (Comandos)"], width));
	return lines;
}
/** Qué decide el efecto de una etapa: su permiso, y la nota (rondas, base, destinos) en segundo plano. */
function effectValue(t: Theme, row: LifecycleStageRow): string {
	const base = row.effect === "unset" ? mark(t, "empty", "sin configurar") : permission(t, row.effect, row.label);
	return row.note ? `${base} ${muted(t, `· ${row.note}`)}` : base;
}
function lifecycleLines(t: Theme, shown: ConfigSnapshot, width: number): string[] {
	const summary = lifecycleSummary(shown.lifecycle), { headline } = summary;
	const lines = hang(`${mark(t, headline.kind, headline.label)} ${muted(t, `· ${headline.note}`)}`, width);
	if (summary.observeOnly) lines.push(...wrapped(["Última aceptada en esta máquina: sólo para observar, no inicia efectos."], width).map((line) => t.fg("warning", line)));
	// Una revisión sin aceptar se muestra para decidir si aceptarla, no como permiso vigente: el aviso va antes de sus filas.
	if (summary.unaccepted) lines.push(...wrapped(["Sin aceptar en esta máquina: estos permisos todavía no rigen y no inician efectos. Aceptalos con /omi-foundations."], width).map((line) => t.fg("warning", line)));
	for (const row of summary.stages ?? []) lines.push(...labeled(t, STAGE_NAMES[row.stage], effectValue(t, row), width));
	return lines;
}
/** Cómo sigue después del PR draft. Es otra cosa que el permiso: continuar no autoriza ningún efecto. */
function continuityValue(t: Theme, mode: ContinuityMode | null, stage: LifecycleStageId | "entry"): string {
	if (mode === "ask") return permission(t, "ask", "pregunta antes de seguir");
	if (mode === "auto") return permission(t, "auto", "sigue sola si los guardrails lo permiten");
	return mode === "manual" ? permission(t, "manual", `espera tu comando: ${COMMANDS[stage]}`) : mark(t, "empty", "sin configurar");
}
function continuityLines(t: Theme, shown: ConfigSnapshot, width: number): string[] {
	const summary = lifecycleSummary(shown.lifecycle);
	if (!summary.stages || summary.entry === null) return wrapped(continuityOverviewLines(shown.lifecycle), width).map((line) => t.fg("muted", line));
	return [...labeled(t, "Entrada", continuityValue(t, summary.entry, "entry"), width), ...summary.stages.flatMap((row) => labeled(t, STAGE_NAMES[row.stage], continuityValue(t, row.continuity, row.stage), width)),
		...wrapped(["Continuar no autoriza efectos: cada uno conserva su permiso."], width).map((line) => t.fg("muted", line))];
}
/** Hashes, origen, workflow, modelo, destinos y presupuesto: todo a la vista, pero después de lo que se decide. */
function detailLines(t: Theme, view: FoundationsView | undefined, config: ConfigView | undefined, session: boolean, width: number): string[] {
	const lines: string[] = [];
	if (view) lines.push(t.bold(" Foundations"), ...wrapped([`Origen: ${view.origin}`], width).map((line) => t.fg("muted", line)));
	if (config?.status === "ready") lines.push(...(lines.length ? [""] : []), t.bold(" Lifecycle"), ...wrapped(lifecycleOverviewLines(config.snapshot.lifecycle), width).map((line) => t.fg("muted", line)));
	return lines.length ? lines : wrapped([waiting(config?.status === "ready" ? undefined : config, session)], width);
}

export function omiViewLines(t: Theme, snapshot: OmiSnapshot, width: number): string[] {
	const { project, services, environments, error, at, now, config, pin, session } = snapshot;
	const ready = config?.status === "ready" ? config : undefined;
	const heading = (title: string) => ["", t.fg("accent", ` ${title}`)];
	const lines = [t.bold(" OMI"), ...wrapped([HELP], width).map((line) => t.fg("dim", line))];
	// Sin datos, cada sección dice por qué; con datos, cada una muestra lo suyo.
	const rows = (build: (shown: ConfigSnapshot) => string[]) => config?.status === "ready" ? build(config.snapshot) : wrapped([waiting(config, session)], width);
	// El vínculo es opcional y se dice una sola vez, en Proyecto: sólo mientras se consulta o si hubo un error se deja el aviso de faltantes.
	const checked = at !== undefined; const linkSaid = !project && !error && checked;

	lines.push(...heading(`FALTA CONFIGURAR${ready ? ` · ${age(ready.at, now)}${ready.refreshing ? " · actualizando…" : ""}` : ""}`));
	if (ready?.error) lines.push(...wrapped([`No se pudo actualizar: ${ready.error}. Se muestra la lectura anterior.`], width).map((line) => t.fg("warning", line)));
	lines.push(...rows((shown) => missing(t, shown, width, linkSaid)));

	lines.push(...heading(`PROYECTO OMI · ${age(at, now)}`));
	if (error) lines.push(...wrapped([`${error}${project ? " · datos desactualizados" : ""}`], width).map((line) => t.fg("warning", line)));
	if (project) {
		lines.push(...wrapped([project], width), "", t.fg("accent", " SERVICIOS Y AMBIENTES"));
		for (const service of services) {
			lines.push(...wrapped([service], width).map((line) => t.bold(line)));
			const serviceEnvironments = environments.filter((environment) => environment.service === service);
			// El estado va al final: partir la línea lo deja a la vista.
			for (const environment of serviceEnvironments) lines.push(...wrapped([`  ${environment.name} · ${environment.version ?? "sin versión"} · ${environment.state}`], width));
			if (!serviceEnvironments.length) lines.push(...wrapped(["  Sin ambientes informados."], width).map((line) => t.fg("muted", line)));
		}
	} else if (!error) {
		lines.push(...hang(checked
			? `${mark(t, "empty", "Sin proyecto OMI vinculado")} ${muted(t, "· opcional: Ship sólo propone destinos OMI si lo vinculás. Usá omi init para vincularlo.")}`
			: mark(t, "loading", "Consultando vínculo y ambientes OMI…"), width));
	}

	const view = foundations(pin, ready?.snapshot);
	lines.push(...heading("FOUNDATIONS · cuándo te pide confirmación el agente"), ...foundationsLines(t, view, width));
	lines.push(...heading("LIFECYCLE · permiso de cada etapa para producir efectos"), ...rows((shown) => lifecycleLines(t, shown, width)));
	lines.push(...heading("CONTINUIDAD · cómo sigue después del PR draft"), ...rows((shown) => continuityLines(t, shown, width)));
	lines.push(...heading("DETALLE TÉCNICO · origen, revisiones, workflow, modelo y presupuesto"), ...detailLines(t, view, config, session, width));
	lines.push("", t.fg("accent", " OPERACIONES OMI"), " Estado, variables, recursos, jobs, versiones, logs y deploys:", " pedilos en Chat. Se conservan las herramientas y confirmaciones.", "", t.fg("dim", " Vista de sólo lectura. Un estado running no es un health check."));
	return lines.map((line) => surface(t, line, width));
}
