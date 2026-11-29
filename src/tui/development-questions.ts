// Presentación de una inferencia: sólo alternativas explícitas, sin interpretar la prosa del modelo.
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Inference } from "../harness/model.ts";
import { askQuestions } from "./questions/ask.ts";

export function inferenceAnswerProblem(answer: string): string | undefined {
 if (!answer.trim()) return "Escribí una respuesta";
 if (answer.trim().length > 4000) return "La respuesta supera 4.000 caracteres; resumila y volvé a responder";
 return undefined;
}

/** La respuesta sigue siendo texto para el reducer; nunca concede permisos ni confirma acciones. */
export async function askInference(ctx: ExtensionContext, inference: Inference, signal: AbortSignal): Promise<string | undefined> {
 // RPC no admite componentes propios: conserva su contrato de input.
 if (ctx.mode !== "tui") return ctx.ui.input(`${inference.id} · ${inference.question}`, `Recomendada: ${inference.recommended}`, { signal });
 const options = inference.options ?? [{ label: inference.recommended, description: "Respuesta recomendada" }];
 const result = await askQuestions(ctx, { title: "Desambiguar el trabajo", questions: [{
  id: inference.id, header: "Decisión", question: inference.question,
  detail: `Recomendada: ${inference.recommended}\nUna respuesta no autoriza acciones ni reemplaza las confirmaciones de OMI.`,
  options, multiSelect: inference.options ? inference.multiSelect ?? false : false,
  recommended: options[0]?.label === inference.recommended,
  freeText: inference.options && inference.freeText === false ? false : { multiline: true, validate: inferenceAnswerProblem },
 }] }, { signal });
 if (result.status === "cancelled") return undefined;
 const answer = result.answers[0];
 if (!answer) return undefined;
 const response = [...answer.options, ...(answer.text ? [answer.text] : [])].join("\n");
 return response || (inference.multiSelect ? "Ninguna de las opciones" : undefined);
}
