// /omi-foundations sin Pi: cada tanda se monta en el componente real de preguntas y recibe las teclas que la
// persona aprieta al verla. Sin teclas (o si no alcanzan) cerrarla es Esc: el flujo sale sin escribir.
import type { Ask } from "../../src/tui/development-process-ask.ts";
import type { ProcessDraft, ProcessFacts } from "../../src/tui/development-process-draft.ts";
import { processConfig, withLifecycleDefaults } from "../../src/harness/process-config.ts";
import type { FoundationsBlock } from "../../src/harness/foundations.ts";
import type { LifecycleConfig } from "../../src/harness/lifecycle-schema.ts";
import type { QuestionBatch } from "../../src/tui/questions/batch.ts";
import { mountQuestions } from "./questions.ts";

/** La tecla de la opción que dice `label` en la pantalla, por ejemplo «2» para «2. Todo automático». */
export function optionKey(screen: string, label: RegExp): string {
	for (const line of screen.split("\n")) {
		const match = /^\s*(?:›\s)?(\d)\.\s(?:\[[ x]\]\s)?(.*)$/.exec(line.trim().replace(/^│\s*/, ""));
		if (match && label.test(match[2]!)) return match[1]!;
	}
	throw new Error(`No hay una opción ${label} en:\n${screen}`);
}
export interface Shown { title: string; screens: string[]; batch: QuestionBatch }
/** `keys`: lo que la persona aprieta al ver la primera pantalla de cada tanda. */
/** La tecla de una opción de la pregunta `id` de la tanda, aunque esté en otra pestaña y no se vea. */
export function keyIn(batch: QuestionBatch, id: string, label: RegExp): string {
	const index = batch.questions.find((question) => question.id === id)?.options.findIndex((option) => label.test(option.label)) ?? -1;
	if (index < 0) throw new Error(`No hay una opción ${label} en la pregunta ${id}`);
	return String(index + 1);
}
export function scriptedAsk(keys: (screen: string, title: string, batch: QuestionBatch) => readonly string[] | undefined, size = { columns: 100, rows: 40 }): { ask: Ask; shown: Shown[] } {
	const shown: Shown[] = [];
	const ask: Ask = async (batch) => {
		// Un guion que da vueltas (por ejemplo, volver siempre al mismo menú) falla en vez de colgar el test.
		if (shown.length >= 200) throw new Error(`Más de 200 tandas: el guion no termina. Última: ${shown.at(-1)?.title}`);
		const m = mountQuestions(batch, size), screens = [m.screen()];
		for (const key of keys(screens[0]!, batch.title, batch) ?? []) { if (m.result()) break; m.press(key); screens.push(m.screen()); }
		shown.push({ title: batch.title, screens, batch });
		return m.result() ?? { status: "cancelled" };
	};
	return { ask, shown };
}
export const REPO = "acme/app";
export function draftOf(foundations?: FoundationsBlock | null, lifecycle?: LifecycleConfig | null, base: string | null = "main"): ProcessDraft {
	const config = processConfig(REPO, foundations, lifecycle);
	return { config: base && !lifecycle ? withLifecycleDefaults(config, base) : config, allowed: [], profiles: { version: 1, defaultProfile: null, profiles: [] }, next: null };
}
export function factsOf(change: Partial<ProcessFacts> = {}): ProcessFacts {
	return { repo: REPO, kbBlocked: undefined, lifecycleBlocked: undefined, detection: undefined, models: () => [], session: true, github: { methods: async () => null, checks: async () => null }, ...change };
}
