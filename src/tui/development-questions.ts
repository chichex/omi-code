// Presentación de una inferencia: sólo alternativas explícitas, sin interpretar la prosa del modelo.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Inference } from "../harness/model.ts";
import { askQuestions } from "./questions/ask.ts";
import type { QuestionAnswer } from "./questions/batch.ts";

const NONE = "Ninguna de las opciones";
const combinedAnswer = (answer: QuestionAnswer): string => [...answer.options, ...(answer.text ? [answer.text] : [])].join("\n");
function inferenceSelectionProblem(answer: QuestionAnswer): string | undefined {
 if (!answer.options.length && !answer.text) return "Elegí una opción, Ninguna de las opciones o escribí otra respuesta";
 if (answer.options.includes(NONE) && (answer.options.length > 1 || answer.text)) return "Elegí Ninguna de las opciones sola, o desmarcala para combinar otras respuestas";
 return inferenceAnswerProblem(combinedAnswer(answer));
}

export function inferenceAnswerProblem(answer: string): string | undefined {
 if (!answer.trim()) return "Escribí una respuesta";
 if (answer.trim().length > 4000) return "La respuesta supera 4.000 caracteres; resumila y volvé a responder";
 return undefined;
}

/** La respuesta sigue siendo texto para el reducer; nunca concede permisos ni confirma acciones. */
export async function askInference(ctx: ExtensionContext, inference: Inference, signal: AbortSignal): Promise<string | undefined> {
 // RPC no admite componentes propios: conserva su contrato de input.
 if (ctx.mode !== "tui") return ctx.ui.input(`${inference.id} · ${inference.question}`, `Recomendada: ${inference.recommended}`, { signal });
 const multiSelect = !!inference.options && (inference.multiSelect ?? false);
 const options = [...(inference.options ?? [{ label: inference.recommended, description: "Respuesta recomendada" }]),
  ...(multiSelect ? [{ label: NONE, description: "No elegir ninguna alternativa" }] : [])];
 const result = await askQuestions(ctx, { title: "Desambiguar el trabajo", questions: [{
  id: inference.id, header: "Decisión", question: inference.question,
  detail: `Recomendada: ${inference.recommended}\nUna respuesta no autoriza acciones ni reemplaza las confirmaciones de OMI.`,
  options, multiSelect, validateAnswer: inferenceSelectionProblem,
  recommended: options[0]?.label === inference.recommended,
  freeText: inference.options && inference.freeText === false ? false : { multiline: true, validate: inferenceAnswerProblem },
 }] }, { signal });
 if (result.status === "cancelled") return undefined;
 const answer = result.answers[0];
 if (!answer) return undefined;
 // «Ninguna» sola no dice qué se quiere: la inferencia sigue pendiente en vez de quedar «decidida».
 if (!answer.text && answer.options.length === 1 && answer.options[0] === NONE) return undefined;
 return combinedAnswer(answer) || undefined;
}
