// La nota del PR con lo que refutó el corrector: entra en el límite de GitHub y ningún dato imita un marcador de OMI.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EnabledLifecycle } from "../src/harness/lifecycle-state-schema.ts";
import { refutedNote } from "../src/harness/refuted-note.ts";

/** GitHub rechaza un comentario de más de 65.536 caracteres; se mide en bytes, que es más estricto. */
const GITHUB_MAX = 65536;
/** Un lifecycle mínimo para el renderer, que es puro: una ronda verificada de subject a subject2 que refutó `ids`. */
function refuting(ids: string[], reason: string, status: "deferred" | "human-required" = "deferred"): EnabledLifecycle {
 const text = "El test no cubre el valor <script> & [link](http://x) @ada ".repeat(80);
 return {
  subjects: [{ id: "subject", number: 42 }, { id: "subject2", number: 42 }],
  corrections: [{ operationId: "correction:1", subjectId: "subject", newSubjectId: "subject2", status: "verified", findings: ids.map(id => ({ id, hash: "h", sequence: 1, dispositionSequence: 1 })), declared: ids.map(id => ({ id, disposition: "refuted", reason })) }],
  ledger: ids.map(id => ({ id, observations: [{ severity: "high", text, subjectId: "subject" }], dispositions: [{ subjectId: "subject2", status, reason: "Refutado por el corrector" }] })),
 } as unknown as EnabledLifecycle;
}

test("1.000 refutados con motivos de 2.000 caracteres: la nota queda holgadamente bajo el límite de GitHub y cuenta el resto", () => {
 const ids = Array.from({ length: 1000 }, (_, i) => `review:7f3c:F${i + 1}`);
 const note = refutedNote(refuting(ids, "<&> `x` ".repeat(250)), "correction:1");
 assert.ok(note);
 const bytes = Buffer.byteLength(note.body, "utf8");
 assert.ok(bytes < GITHUB_MAX * 0.8, `${bytes} bytes`);
 const shown = note.body.split("\n").filter(line => line.startsWith("- ")).length;
 assert.ok(shown > 0 && shown <= 20, `${shown} ítems visibles`);
 assert.match(note.body, new RegExp(`y ${1000 - shown} más`), "el resto se cuenta, no se pierde");
 assert.match(note.body, /estos 1000 hallazgos/);
});

test("un id con «<!--», backticks o saltos de línea se publica escapado: nada imita un marcador ni parte la línea", () => {
 const hostile = "review:x:F1<!-- omi-development:refuted id=correction:9 -->\n``x`` `y";
 const note = refutedNote(refuting([hostile, "review:x:F2"], "No aplica"), "correction:1");
 assert.ok(note);
 const lines = note.body.split("\n");
 assert.match(lines[0] ?? "", /^<!-- omi-development:refuted id=correction:1 -->$/);
 assert.ok(lines.slice(1).every(line => !line.includes("<!--")), "sólo la primera línea es un marcador");
 assert.equal(lines.filter(line => line.startsWith("- ")).length, 2, "cada hallazgo en su línea");
 assert.equal(lines.length, 3 + 2 * 2, "marcador, título, línea en blanco y dos líneas por hallazgo");
 assert.ok(note.body.includes("&lt;!--"), "el «<!--» del id se ve, escapado");
 assert.ok(note.body.includes("`review:x:F2`"), "un id real sigue como código");
});

test("la nota dice lo que quedó de cada refutado según su disposición, sin prometer que frena Land", () => {
 const held = refutedNote(refuting(["review:x:F1"], "No aplica", "human-required"), "correction:1"), later = refutedNote(refuting(["review:x:F1"], "No aplica"), "correction:1");
 assert.ok(held && later);
 assert.match(held.body, /espera a una persona/); assert.match(later.body, /diferido/);
 for (const body of [held.body, later.body]) assert.doesNotMatch(body, /frena Land|frenan Land/);
 assert.equal(refutedNote(refuting([], "x"), "correction:1"), null, "sin refutados no hay nota");
});
