// Texto de las confirmaciones nativas de OMI (#122). El diálogo es de Pi y no se reemplaza: sólo se ordena lo que dice.
// De arriba abajo: qué pasa, a dónde, sobre qué exactamente, con qué checks y qué advertir. Texto plano: el diálogo
// nativo no pinta colores, así que cada estado lleva su símbolo y su palabra.
import type { LandFacts } from "../harness/land-schema.ts";
import { SEMANTICS } from "./workspace/semantics.ts";

/** Resultado observado de un check. `unknown`: GitHub no dio un resultado; nunca cuenta como ok. */
export type CheckState = "ok" | "failed" | "running" | "unknown";
export interface ConfirmationCheck { name: string; state: CheckState }
// Un check que corre está «en curso» (●) en el vocabulario común; ◷ es «en espera» y no se usa para otra cosa.
const MARK: Record<CheckState, string> = { ok: SEMANTICS.ok.symbol, failed: SEMANTICS.failed.symbol, running: SEMANTICS.running.symbol, unknown: SEMANTICS.unknown.symbol };
const WORD: Record<CheckState, string> = { ok: "ok", failed: "falló", running: "corriendo", unknown: "sin resultado" };
/** Lo que pide atención primero: un fallo nunca queda debajo de los verdes. */
const ORDER: readonly CheckState[] = ["failed", "running", "unknown", "ok"];

/** Lo que llega de GitHub se muestra como texto plano, en una sola línea: sin controles, saltos ni formato invisible (bidi). Un nombre no puede forjar otra fila. */
export const plain = (value: string): string => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();

/** Un resumen con los conteos y una fila por check, los que fallaron o siguen sin resultado primero. Que un check haya corrido bien no es una aprobación. */
export function checkLines(checks: readonly ConfirmationCheck[]): string[] {
	if (!checks.length) return ["Checks: ninguno informado"];
	const summary = ORDER.flatMap((state) => { const count = checks.filter((check) => check.state === state).length; return count ? [`${count} ${WORD[state]}`] : []; }).join(" · ");
	return [`Checks: ${summary}`, ...ORDER.flatMap((state) => checks.filter((check) => check.state === state).map((check) => `  ${MARK[state]} ${plain(check.name) || "check"} ${WORD[state]}`))];
}

type LandCheckState = LandFacts["checks"][number]["state"];
// Land recibe los checks ya normalizados por lifecycle-github-review.ts: error, cancelled, timed_out, action_required y
// startup_failure llegan como failure. El Record obliga a ubicar cada estado del schema: uno nuevo no compila hasta mapearlo.
const LAND_STATE: Record<LandCheckState, CheckState> = { success: "ok", failure: "failed", pending: "running", unknown: "unknown" };
/** Un check de los hechos de Land como fila de la confirmación. */
export const landCheck = (check: { context: string; state: LandCheckState }): ConfirmationCheck => ({ name: check.context, state: LAND_STATE[check.state] });

export interface ConfirmationFacts {
	/** Lo que pasa si la persona dice que sí, en una frase. */
	effect: string;
	/** A dónde va: repo y rama, ambiente, base. */
	destination?: string;
	/** Qué es exactamente: título, rama, SHA completo, comando. Cada línea es un dato. */
	identity: readonly string[];
	/** Sin esta clave no hay bloque; con una lista vacía dice que no se informó ninguno. */
	checks?: readonly ConfirmationCheck[];
	/** Las reviews observadas, en una línea debajo de los checks: van aparte porque un check en verde no es una aprobación. */
	reviews?: string;
	/** Lo que puede sorprender después del sí. Va al final, con su marca. */
	warnings?: readonly string[];
}
/** Los bloques en su orden, separados por una línea en blanco. Un bloque vacío no se escribe. */
export function confirmationMessage(facts: ConfirmationFacts): string {
	const blocks: string[][] = [
		[facts.effect, ...(facts.destination ? [`Destino: ${facts.destination}`] : [])],
		facts.identity.length ? ["Identidad:", ...facts.identity.map((line) => `  ${line}`)] : [],
		[...(facts.checks ? checkLines(facts.checks) : []), ...(facts.reviews !== undefined ? [`Reviews: ${facts.reviews}`] : [])],
		(facts.warnings ?? []).map((warning) => `${SEMANTICS.attention.symbol} ${warning}`),
	];
	return blocks.filter((block) => block.length).map((block) => block.join("\n")).join("\n\n");
}
