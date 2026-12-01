// Bloque 2 · Comandos: qué comandos piden tu sí antes de correr (las reglas de Foundations, el editor de reglas o
// ninguno) y cuáles ya no preguntan en este repo, en esta máquina («Sí, y no volver a preguntar»). Reemplaza a
// /omi-permitidos. Sólo edita el borrador: quitar un permitido o cambiar una regla se escribe al Guardar.
import { prefixLabel } from "../harness/command-allow.ts";
import { MAX_RULES, ruleProblem, visibleText } from "../harness/foundations.ts";
import { applyCommands, readCommands } from "../harness/process-knobs.ts";
import { askAll, askMany, FlowCancelled, type Ask, type OneOf } from "./development-process-ask.ts";
import type { ProcessBlock, ProcessDraft } from "./development-process-draft.ts";
import type { Question, QuestionAnswer } from "./questions/batch.ts";

const ABOUT_RULES = "Un comando que coincide con una regla pide tu sí antes de correr. No es una lista de permisos. Los comandos compuestos también piden el sí. Ejemplo de regla: npm publish*";
const SYNTAX = "Escribí un patrón para la línea completa. * = cualquier texto; ? = un carácter; \\*, \\? y \\\\ son literales.";
const DONE = "Listo", ADD = "Agregar regla", REMOVE = "Quitar regla", KEEP_RULE = "Conservar regla";
type Rules = "keep" | "edit" | "none";
type Allowed = "keep" | "review";

const closed = (id: string, header: string, prompt: string, options: [string, string][], detail?: string): Question => ({
	id, header, question: prompt, options: options.map(([label, description]) => ({ label, description })), multiSelect: false, recommended: true, freeText: false, ...(detail ? { detail } : {}),
});
async function answered(ask: Ask, title: string, question: Question): Promise<QuestionAnswer | undefined> {
	const answer = await ask({ title, questions: [question] });
	if (answer.status === "cancelled") throw new FlowCancelled();
	return answer.answers[0];
}
/** Una regla: conservarla, cambiar su texto o quitarla. Sin `index`, agregar una nueva. */
async function editRule(ask: Ask, title: string, rules: string[], index: number | undefined): Promise<void> {
	const current = index === undefined ? undefined : rules[index];
	const options: [string, string][] = current === undefined ? [[DONE, "No agrega una regla"]] : [[KEEP_RULE, "Mantiene este patrón exacto"], [REMOVE, "Quita sólo este patrón"]];
	const question: Question = { ...closed("rule", "Regla", current === undefined ? "¿Qué regla querés agregar?" : "¿Qué hacés con esta regla?", options, current === undefined ? SYNTAX : `Regla actual: «${visibleText(current)}»\n${SYNTAX}`),
		freeText: { multiline: false, verbatim: true, validate: (value) => ruleProblem(value) ?? (rules.some((rule, i) => i !== index && rule === value) ? "Ya existe ese patrón exacto" : undefined) } };
	const picked = await answered(ask, `${title} · ${current === undefined ? "Nueva regla" : "Regla"}`, question);
	if (picked?.text) { if (index === undefined) rules.push(picked.text); else rules[index] = picked.text; }
	else if (index !== undefined && picked?.options[0] === REMOVE) rules.splice(index, 1);
}
/** El editor de reglas de siempre: una por vez, hasta Listo. Devuelve la lista editada. */
export async function editRules(ask: Ask, title: string, initial: readonly string[]): Promise<string[]> {
	const rules = [...initial];
	for (;;) {
		const labels = rules.map((rule, i) => `Regla ${i + 1} · ${visibleText(rule)}`);
		const options: [string, string][] = [[DONE, "Vuelve con estas reglas"], ...(rules.length < MAX_RULES ? [[ADD, "Escribí el patrón de una sola regla"] as [string, string]] : []),
			...labels.map((label): [string, string] => [label, "Abrir esta regla para conservarla, cambiarla o quitarla"])];
		const picked = (await answered(ask, `${title} · Reglas`, closed("rules", "Reglas", `¿Qué cambiás en las reglas? (${rules.length}/${MAX_RULES})`, options, ABOUT_RULES)))?.options[0];
		if (picked === DONE) return rules;
		const index = picked === undefined ? -1 : labels.indexOf(picked);
		if (picked !== ADD && index < 0) throw new Error("Respuesta inválida del editor de reglas; no se guardó nada.");
		await editRule(ask, title, rules, index < 0 ? undefined : index);
	}
}

const ruleCount = (count: number) => count === 1 ? "1 regla" : `${count} reglas`;
function rulesPick(draft: ProcessDraft): OneOf<Rules> {
	const count = draft.config.foundations.confirmar.length, off = readCommands(draft.config) === "none";
	const keep = off ? `Vuelven a valer ${ruleCount(count)} guardadas` : count ? `${ruleCount(count)} piden tu sí antes de correr` : "Sin reglas: ningún comando pide tu sí por Foundations";
	const choices = [
		{ label: "Conservar las reglas", description: keep, value: "keep" as const },
		{ label: "Cambiar reglas", description: "Abre el editor: agregar, cambiar o quitar una regla por vez", value: "edit" as const },
		{ label: "No preguntar ninguno", description: "Apaga las reglas sin borrarlas: ningún comando pide tu sí por Foundations", value: "none" as const },
	];
	const list = draft.config.foundations.confirmar.map((rule) => `• ${visibleText(rule)}`).join("\n") || "Sin reglas guardadas.";
	return { id: "reglas", header: "Confirmación", question: "¿Qué comandos te piden confirmación antes de correr?", detail: `${ABOUT_RULES}\n${list}`, choices, current: off ? choices[2] : choices[0] };
}
function allowedPick(draft: ProcessDraft): OneOf<Allowed> {
	const list = draft.allowed.map((prefix) => visibleText(prefixLabel(prefix))).join(", ");
	const choices = [{ label: "Conservar", description: `Siguen sin preguntar: ${list}`, value: "keep" as const }, { label: "Revisar", description: "Muestra la lista y deja quitar", value: "review" as const }];
	return { id: "permitidos", header: "Permitidos", question: "¿Qué comandos ya no te preguntan en este repo?", detail: "Se agregan con «Sí, y no volver a preguntar» al autorizar un comando simple. Valen en esta máquina.", choices, current: choices[0] };
}

async function editCommands(draft: ProcessDraft, ask: Ask, title: string): Promise<ProcessDraft> {
	const picks: [OneOf<Rules>, ...OneOf<Allowed>[]] = [rulesPick(draft), ...(draft.allowed.length ? [allowedPick(draft)] : [])];
	const [rules, allowed] = await askAll(ask, title, picks) as [Rules, Allowed | undefined];
	let config = draft.config, kept = draft.allowed;
	const wanted = rules === "none" ? "none" : "rules";
	if (rules === "edit") config = applyCommands(config, "rules", await editRules(ask, title, config.foundations.confirmar));
	else if (wanted !== readCommands(config)) config = applyCommands(config, wanted);
	if (allowed === "review") {
		const options = draft.allowed.map((prefix) => ({ label: visibleText(prefixLabel(prefix)), description: `Los comandos que empiezan con «${visibleText(prefix)}» vuelven a pedir tu sí si coinciden con una regla` }));
		const removed = await askMany(ask, `${title} · Permitidos`, { id: "quitar", header: "Quitar", question: "¿Cuáles querés quitar? Marcalos y Enter; sin marcar ninguno, quedan todos.", options, initial: [] });
		kept = draft.allowed.filter((prefix) => !removed.includes(visibleText(prefixLabel(prefix))));
	}
	return { ...draft, config, allowed: kept };
}

export const commandsBlock: ProcessBlock = {
	label: "Comandos",
	unavailable: (_draft, facts) => facts.kbBlocked,
	today({ config, allowed }) {
		const count = config.foundations.confirmar.length;
		const rules = readCommands(config) === "none" ? `no pregunta ninguno (${ruleCount(count)} apagadas)` : count ? `${ruleCount(count)} piden confirmación` : "sin reglas";
		return `${rules} · ${allowed.length ? `${allowed.length} ${allowed.length === 1 ? "comando ya no pregunta" : "comandos ya no preguntan"}` : "ningún comando permitido"}`;
	},
	edit: (draft, _facts, ask, title) => editCommands(draft, ask, title),
};
