// Reglas de decisión del proceso (#115): qué hace OMI con una duda, al rendirse y ante una acción incierta.
// Puras: leen el bloque de Foundations aceptado; sin él rige lo de siempre (preguntar y frenar). No conceden permisos.
import type { FoundationsBlock, FoundationsRules } from "./foundations.ts";

export type DoubtRule = FoundationsRules["dudas"];
export type GiveUpRule = FoundationsRules["rendirse"];
export type UncertainRule = FoundationsRules["incierta"];
export interface ProcessRules extends FoundationsRules {
	/** Intentos antes de rendirse. null: sin configurar; 3 vueltas antes del PR y los reintentos que dice operationRetries. */
	intentos: number | null;
}
/** Vueltas antes del PR de un trabajo sin `intentos` configurado: el valor de siempre de `createWorkflow`. */
export const LEGACY_ROUNDS_BEFORE_PR = 3;
/** Lo de siempre: preguntar, frenar y no repetir. Un repo sin configurar mantiene este comportamiento. */
export const LEGACY_RULES: Readonly<ProcessRules> = Object.freeze({ dudas: "preguntar", rendirse: "frenar", incierta: "frenar", intentos: null });

export function processRules(block: FoundationsBlock | null | undefined): ProcessRules {
	const rules = block?.reglas;
	return { dudas: rules?.dudas ?? LEGACY_RULES.dudas, rendirse: rules?.rendirse ?? LEGACY_RULES.rendirse, incierta: rules?.incierta ?? LEGACY_RULES.incierta, intentos: block?.intentos ?? null };
}
/** Vueltas (retry) antes del PR para un trabajo nuevo. */
export const roundsBeforePr = (rules: ProcessRules): number => rules.intentos ?? LEGACY_ROUNDS_BEFORE_PR;
/** ¿Decide sola ante una duda? Cuando sí, elige la opción recomendada y la anota en el PR. `approved`: la receta vigente
 * está aprobada (isApproved). decidir decide siempre; preguntar, nunca; decidir_tras_receta, sólo con la receta aprobada.
 * Ej.: con decidir_tras_receta, una inferencia de Resolver pregunta y un pause de Implementar se decide. */
export function decidesAlone(rules: ProcessRules, approved: boolean): boolean {
	switch (rules.dudas) {
		case "decidir": return true;
		case "preguntar": return false;
		case "decidir_tras_receta": return approved;
		default: { const unhandled: never = rules.dudas; throw new Error(`Dudas desconocida: ${String(unhandled)}`); }
	}
}
/** ¿Sigue al quedarse sin intentos? `security`: lo que frena es un blocker de seguridad. */
export function keepsGoing(rules: ProcessRules, security = false): boolean {
	return rules.rendirse === "seguir" || rules.rendirse === "seguir_salvo_security" && !security;
}
/** Una acción incierta que GitHub no deja leer: frenar, o darla por fallida y repetirla. La que se puede leer se reconcilia siempre. */
export const retriesUnreadable = (rules: ProcessRules): boolean => rules.incierta === "repetir";
/** Reintentos automáticos de una operación que falló (de forma confirmada, o incierta con repetir). Con Intentos, ese número.
 * Sin Intentos, Acción incierta = repetir usa `roundsAfterPr` (las rondas post-PR del lifecycle, el «después» del bloque
 * Intentos): así «Todo automático» repite aunque nunca se configuró Intentos. Con frenar, ninguno: lo de siempre. */
export const operationRetries = (rules: ProcessRules, roundsAfterPr: number): number => rules.intentos ?? (retriesUnreadable(rules) ? roundsAfterPr : 0);
