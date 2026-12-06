// El comentario que deja cada Review de OMI (GHA o local) en el PR: qué abre una ronda de corrección y qué queda anotado.
// Puro: lo publica el host. Con Review por GitHub no hay comentario: los de los revisores ya están en el PR.
// Todo texto del reviewer pasa por text/cell de markdown.ts: en GitHub nada queda activo (links, menciones, HTML).
import type { EnabledLifecycle } from "./lifecycle-state-schema.ts";
import { cell, text } from "./markdown.ts";
import { DEFERRED_SEVERITIES, type ReviewSeverity } from "./review-severity.ts";

/** El marcador va solo en la primera línea: omiAuthored lo reconoce por el prefijo omi-development: y el host lo busca
 * antes de publicar, así la misma Review no se comenta dos veces. Ej.: «<!-- omi-development:review id=review:1f… -->». */
export const REVIEW_MARKER = /^<!-- omi-development:review id=([A-Za-z0-9:._-]+) -->/;
/** Filas visibles entre las dos secciones; el resto se cuenta con «y N más». Mantiene el comentario corto y lejos del tope de GitHub. */
const MAX_ROWS = 20;
const MAX_EXCERPT = 200;
// Lo que se corrige va del más grave al menos: así lo urgente queda arriba.
const RANK: Record<ReviewSeverity, number> = { critical: 0, high: 1, medium: 2, unknown: 3, low: 4 };
export interface ReviewComment { id: string; number: number; title: string; body: string }
type Operation = EnabledLifecycle["operations"][number];
type Observation = EnabledLifecycle["ledger"][number]["observations"][number];

const succeeded = (o: Operation): boolean => o.kind === "review" && o.status === "confirmed" && o.receipt.outcome === "succeeded";
/** La última Review que salió bien en el HEAD actual: la que Land vuelve a anotar si su comentario no llegó al PR. */
export function latestReviewOperation(s: EnabledLifecycle): string | undefined {
 return s.operations.findLast(o => succeeded(o) && o.subjectId === s.currentSubject)?.id;
}
/** Una línea: espacios colapsados y, si es larga, cortada en el último espacio antes del tope, con «…». Una sola palabra
 * más larga que el tope se corta igual. Cuenta por carácter, no por unidad UTF-16: nunca parte un emoji.
 * Ej.: excerpt("uno dos tres cuatro", 9) → «uno dos…». */
export function excerpt(value: string, max = MAX_EXCERPT): string {
 const flat = value.replace(/\s+/g, " ").trim(), chars = Array.from(flat);
 if (chars.length <= max) return flat;
 const head = chars.slice(0, max).join(""), space = head.lastIndexOf(" ");
 return `${space > 0 ? head.slice(0, space) : head}…`;
}
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
function section(title: string, rows: Observation[], hidden: number): string[] {
 if (!rows.length && !hidden) return [];
 const table = rows.length ? ["", "| Severidad | Hallazgo |", "|---|---|", ...rows.map(o => `| ${o.severity} | ${cell(text(excerpt(o.text)))} |`)] : [];
 return ["", title, ...table, ...(hidden ? ["", `y ${hidden} más`] : [])];
}
/** El comentario de una Review de OMI confirmada y exitosa, o null si no corresponde (fallida, inexistente o por GitHub).
 * N cuenta sólo las Reviews que salieron bien, en orden: es estable entre el primer intento y el reintento de Land.
 * Ej.: «Review 2 de OMI · HEAD abc1234», «1 a corregir, 3 anotados.» y una tabla por sección. */
export function reviewComment(s: EnabledLifecycle, operationId: string): ReviewComment | null {
 const reviews = s.operations.filter(succeeded), index = reviews.findIndex(o => o.id === operationId), op = reviews[index];
 const provider = op && s.pins.find(p => p.accepted.blockHash === op.configHash)?.accepted.block.review.provider.kind;
 const subject = op && s.subjects.find(x => x.id === op.subjectId);
 if (!op || !subject || !provider || provider === "github") return null;
 // Fuera del alfabeto del marcador queda «_»: un id raro no rompe el comentario ni el dedup.
 const id = op.id.replace(/[^A-Za-z0-9:._-]/g, "_"), title = `Review ${index + 1} de OMI`;
 const observed = s.ledger.flatMap(f => { const o = f.observations.findLast(x => x.operationId === op.id); return o ? [o] : []; });
 const fix = observed.filter(o => !DEFERRED_SEVERITIES.includes(o.severity)).sort((a, b) => RANK[a.severity] - RANK[b.severity]);
 const noted = observed.filter(o => DEFERRED_SEVERITIES.includes(o.severity));
 const summary = [fix.length ? `${fix.length} a corregir` : "", noted.length ? plural(noted.length, "anotado", "anotados") : ""].filter(Boolean).join(", ");
 const shownFix = fix.slice(0, MAX_ROWS), shownNoted = noted.slice(0, MAX_ROWS - shownFix.length);
 const body = [`<!-- omi-development:review id=${id} -->`, `**${title} · HEAD ${subject.headSha.slice(0, 7)}**`, "", summary ? `${summary}.` : "Sin hallazgos.",
  ...section("**A corregir** (abren una ronda de corrección)", shownFix, fix.length - shownFix.length),
  ...section("**Anotados** (severidad baja, no abren ronda)", shownNoted, noted.length - shownNoted.length)].join("\n");
 return { id, number: subject.number, title, body };
}
