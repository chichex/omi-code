// Presenter de la pestaña OMI: el proyecto vinculado, sus servicios y ambientes, y la entrada a Perfiles (tecla p).
// Sin el harness (#133) no muestra Foundations, lifecycle, continuidad ni lo que falta configurar.
// Puro: recibe lo que leyó el controlador; la carga y las teclas viven ahí.
import type { Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { EnvironmentStatus } from "./data.ts";
import { surface, text } from "./presentation.ts";
import { age } from "./read-views.ts";
import { mark } from "./semantics.ts";

export interface OmiSnapshot {
	project: string | undefined; services: readonly string[]; environments: readonly EnvironmentStatus[]; error: string | undefined; at: number | undefined; now: number;
}
const HELP = "r actualizar · p perfiles · Esc chat";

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
const muted = (t: Theme, value: string): string => t.fg("muted", text(value));

export function omiViewLines(t: Theme, snapshot: OmiSnapshot, width: number): string[] {
	const { project, services, environments, error, at, now } = snapshot;
	const heading = (title: string) => ["", t.fg("accent", ` ${title}`)];
	const lines = [t.bold(" OMI"), ...wrapped([HELP], width).map((line) => t.fg("dim", line))];
	const checked = at !== undefined;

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
			? `${mark(t, "empty", "Sin proyecto OMI vinculado")} ${muted(t, "· opcional. Usá omi init para vincularlo.")}`
			: mark(t, "loading", "Consultando vínculo y ambientes OMI…"), width));
	}

	lines.push(...heading("PERFILES"), ...hang(`${t.bold("p")} ${muted(t, "abre Perfiles: el Orquestador de tu perfil es el modelo del chat.")}`, width));
	lines.push("", t.fg("accent", " OPERACIONES OMI"), " Estado, variables, recursos, jobs, versiones, logs y deploys:", " pedilos en Chat. Se conservan las herramientas y confirmaciones.", "", t.fg("dim", " Vista de sólo lectura. Un estado running no es un health check."));
	return lines.map((line) => surface(t, line, width));
}
