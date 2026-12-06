// Bloque 1 · Autonomía: cómo avanza cada etapa (dos pantallas con pestañas) y qué hace OMI ante una duda, al
// quedarse sin intentos y ante una acción incierta. Una elección por etapa cubre su continuidad y su modo.
import { applyStageChoice, PROCESS_STAGES, readStageChoice, stageChoices, type ProcessConfig, type ProcessStage, type StageChoice } from "../harness/process-config.ts";
import { applyRules, readRules } from "../harness/process-knobs.ts";
import { CHOICE_LABELS, DOUBT_LABELS, GIVE_UP_LABELS, STAGE_LABELS, UNCERTAIN_LABELS } from "../harness/process-summary.ts";
import { askAll, type Choice, type OneOf } from "./development-process-ask.ts";
import type { ProcessBlock, ProcessDraft } from "./development-process-draft.ts";

interface StageText { name: string; header: string; auto: string; ask: string; manual?: string }
/** Cada opción dice la acción concreta de la etapa. */
const STAGES: Record<ProcessStage, StageText> = {
	arranque: { name: "el arranque", header: "Arranque", auto: "Empieza sin preguntarte", ask: "Te pregunta antes de empezar" },
	receta: { name: "la receta", header: "Receta", auto: "La aprueba sola", ask: "Te pregunta antes de aprobarla" },
	push_pr: { name: "el push y el PR draft", header: "Push y PR", auto: "Pushea y abre el draft sin preguntarte", ask: "Te pregunta antes de pushear; ese sí también adopta el PR" },
	review: { name: "la Review", header: "Review", auto: "La dispara sin preguntarte", ask: "Te pregunta antes de dispararla", manual: "Se detiene; seguís con /omi-work review" },
	fix: { name: "la corrección", header: "Corrección", auto: "Corrige y pushea sin preguntarte", ask: "Te pregunta antes de corregir", manual: "Se detiene; seguís con /omi-work fix" },
	land: { name: "Land (el merge)", header: "Land", auto: "Mergea sin preguntarte", ask: "Te pregunta antes de mergear", manual: "Se detiene; seguís con /omi-work land" },
	ship: { name: "Ship (la entrega)", header: "Ship", auto: "Deploya sin preguntarte", ask: "Te pregunta antes de deployar", manual: "Se detiene; seguís con /omi-work ship" },
};
type StageAnswer = StageChoice | "keep";
const DOUBTS_DETAIL = [
	"Cuenta como duda:",
	"• un pedido ambiguo (needs-info);",
	"• una inferencia con confianza menor a 80, irreversible o sin referencias;",
	"• un cambio de alcance sin cita;",
	"• un hallazgo que pide a una persona, o una corrección que el evaluador no da por segura;",
	"• que el agente quiera pausar o preguntarte con omi_ask.",
	"Al decidir solo, elige la opción recomendada y la anota en el PR.",
	"«Preguntar hasta aprobar la receta»: te pregunta el pedido ambiguo y las inferencias; desde la receta aprobada (también después del PR) decide sola.",
].join("\n");
const GIVE_UP_DETAIL = [
	"«Seguir» según el caso:",
	"• rojo o lente antes del PR (también un blocker de security): acepta el riesgo, lo anota y publica;",
	"• hallazgos de la Review que quedan después de las rondas: pasa a Land con los hallazgos anotados;",
	"• la Review no corre: sigue sin Review, anotado.",
	"Si GitHub rechaza el merge después de los intentos (por ejemplo, por conflictos), frena siempre.",
].join("\n");
const UNCERTAIN_DETAIL = "Una acción incierta que sí se puede leer se reconcilia sola, sin repetirla. Ejemplo: se corta la red durante un dispatch de deploy y GitHub no muestra el run; repetir puede deployar dos veces.";

function stagePick(config: ProcessConfig, stage: ProcessStage): OneOf<StageAnswer> {
	const text = STAGES[stage], reading = readStageChoice(config, stage);
	const describe: Record<StageChoice, string> = { auto: text.auto, ask: text.ask, manual: text.manual ?? "" };
	const choices = stageChoices(stage).map((choice): Choice<StageAnswer> => ({ label: CHOICE_LABELS[choice], description: describe[choice], value: choice }));
	const current = reading === "mixed" ? { value: "keep" as const, label: "Mantener como está", description: "Hoy la etapa está mixta: no cambia nada" }
		: reading ? { value: reading, label: CHOICE_LABELS[reading], description: describe[reading] } : undefined;
	return { id: stage, header: text.header, question: `¿Cómo avanza ${text.name}?`, choices, current };
}
function rulesPicks(config: ProcessConfig) {
	const rules = readRules(config);
	const entries = <K extends string>(labels: Record<K, string>, descriptions: Record<K, string>): Choice<K>[] => (Object.keys(labels) as K[]).map((value) => ({ label: labels[value], description: descriptions[value], value }));
	const current = <K extends string>(labels: Record<K, string>, descriptions: Record<K, string>, value: K) => ({ value, label: labels[value], description: descriptions[value] });
	const doubts = { preguntar: "Te pregunta y espera tu respuesta", decidir_tras_receta: "Te pregunta mientras arma la receta; aprobada, elige la recomendada y la anota en el PR", decidir: "Elige la opción recomendada, sigue y la anota en el PR" };
	const giveUp = { frenar: "Para y te cuenta qué quedó sin resolver", seguir: "Sigue con lo que quedó y lo anota en el PR", seguir_salvo_security: "Como «Seguir», pero un blocker de security frena" };
	const uncertain = { frenar: "Para y te avisa; no repite nada a ciegas", repetir: "La da por fallida y la vuelve a correr" };
	return [
		{ id: "dudas", header: "Dudas", question: "¿Qué hace OMI cuando tiene una duda?", detail: DOUBTS_DETAIL, choices: entries(DOUBT_LABELS, doubts), current: current(DOUBT_LABELS, doubts, rules.dudas) },
		{ id: "rendirse", header: "Al rendirse", question: "¿Qué hace cuando se le acaban los intentos?", detail: GIVE_UP_DETAIL, choices: entries(GIVE_UP_LABELS, giveUp), current: current(GIVE_UP_LABELS, giveUp, rules.rendirse) },
		{ id: "incierta", header: "Incierta", question: "Si una acción queda incierta y GitHub no deja leer cómo terminó, ¿qué hace?", detail: UNCERTAIN_DETAIL, choices: entries(UNCERTAIN_LABELS, uncertain), current: current(UNCERTAIN_LABELS, uncertain, rules.incierta) },
	] as const;
}

async function editAutonomy(draft: ProcessDraft, ask: Parameters<ProcessBlock["edit"]>[2], title: string): Promise<ProcessDraft> {
	let config = draft.config;
	const stages = PROCESS_STAGES.filter((stage) => readStageChoice(config, stage) !== null);
	for (const screen of [stages.slice(0, 4), stages.slice(4)]) {
		if (!screen.length) continue;
		const answers = await askAll(ask, `${title} · Etapas`, screen.map((stage) => stagePick(config, stage)));
		screen.forEach((stage, i) => { const answer = answers[i]; if (answer && answer !== "keep" && answer !== readStageChoice(config, stage)) config = applyStageChoice(config, stage, answer); });
	}
	const [dudas, rendirse, incierta] = await askAll(ask, `${title} · Dudas y frenos`, rulesPicks(config));
	const rules = readRules(config);
	if (dudas !== rules.dudas || rendirse !== rules.rendirse || incierta !== rules.incierta) config = applyRules(config, { dudas, rendirse, incierta });
	return { ...draft, config };
}

export const autonomyBlock: ProcessBlock = {
	label: "Autonomía",
	unavailable: (_draft, facts) => facts.kbBlocked,
	today({ config }) {
		const groups = new Map<string, string[]>();
		for (const stage of PROCESS_STAGES) {
			const reading = readStageChoice(config, stage);
			if (reading) groups.set(CHOICE_LABELS[reading], [...groups.get(CHOICE_LABELS[reading]) ?? [], STAGE_LABELS[stage]]);
		}
		const rules = readRules(config);
		return [...[...groups].map(([choice, names]) => `${choice.toLowerCase()}: ${names.join(", ")}`),
			`dudas: ${DOUBT_LABELS[rules.dudas].toLowerCase()}`, `al rendirse: ${GIVE_UP_LABELS[rules.rendirse].toLowerCase()}`, `acción incierta: ${UNCERTAIN_LABELS[rules.incierta].toLowerCase()}`].join(" · ");
	},
	edit: (draft, _facts, ask, title) => editAutonomy(draft, ask, title),
};
