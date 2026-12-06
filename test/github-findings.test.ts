import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_FINDING_TEXT, findingText, omiAuthored, reviewerFinding } from "../src/harness/github-findings.ts";
import { autonomyComment } from "../src/tui/development-autonomy.ts";
import { autonomyEntry } from "./helpers/autonomy.ts";

// El comentario que deja cada Review de OMI en el PR (D): lo arma src/harness/review-comment.ts.
const REVIEW_NOTE = "<!-- omi-development:review id=review:1 -->\n**Review 1 de OMI · HEAD abc1234**\n\n1 a corregir.\n\n| Severidad | Hallazgo |\n|---|---|\n| medium | Falta el caso 3 |";

test("omiAuthored reconoce el marcador de OMI sólo al inicio del cuerpo y cerrado", () => {
 assert.equal(omiAuthored(autonomyComment(autonomyEntry("autonomy:1", "Siguió sin rondas"))), true, "lo que decidió sola");
 assert.equal(omiAuthored("<!-- omi-development:pausa -->\nPausado"), true, "cualquier nota con el marcador");
 assert.equal(omiAuthored(REVIEW_NOTE), true, "el comentario de una Review de OMI (D)");
 assert.equal(omiAuthored("Cito: <!-- omi-development:autonomy id=autonomy:1 -->"), false, "citarlo en el medio no lo vuelve de OMI");
 assert.equal(omiAuthored("<!-- omi-development:autonomy id=autonomy:1\n-->"), false, "un marcador sin cerrar en su línea no es de OMI");
 assert.equal(omiAuthored("<!-- otra herramienta -->\nHola"), false);
});

test("reviewerFinding: sólo un revisor configurado, sin distinguir mayúsculas, y nunca una nota de OMI", () => {
 assert.equal(reviewerFinding(["ada"], "Ada", "Falta el caso 3"), true);
 assert.equal(reviewerFinding(["Ada"], "ada", "Falta el caso 3"), true);
 assert.equal(reviewerFinding(["ada"], "mallory", "Falta el caso 3"), false);
 assert.equal(reviewerFinding(["ada"], null, "Falta el caso 3"), false, "sin autor no hay revisor");
 assert.equal(reviewerFinding(["ada"], "ada", autonomyComment(autonomyEntry("autonomy:1", "x"))), false);
 assert.equal(reviewerFinding(["ada"], "ada", REVIEW_NOTE), false, "la Review de OMI publicada con la cuenta de un revisor tampoco");
 assert.equal(reviewerFinding([], "ada", "Falta el caso 3"), false, "sin revisores (local/GHA) no hay hallazgos de GitHub");
});

test("findingText deja el cuerpo corto igual y recorta el largo de forma explícita y estable", () => {
 assert.equal(findingText("Falta el caso 3"), "Falta el caso 3");
 assert.equal(findingText("x".repeat(MAX_FINDING_TEXT)), "x".repeat(MAX_FINDING_TEXT), "justo en el tope no se recorta");
 const long = "y".repeat(10000), cut = findingText(long);
 assert.ok(cut.length <= MAX_FINDING_TEXT); assert.match(cut, /^y+\n… \(recortado: 10000 caracteres; sha256 [0-9a-f]{16}\)$/);
 assert.equal(findingText(long), cut, "mismo cuerpo, mismo texto");
 assert.notEqual(findingText(long + "z"), cut, "otro cuerpo, aunque cambie después del corte, da otro texto");
 // Un emoji justo en el corte no queda partido.
 const emoji = "😀".repeat(5000), safe = findingText(emoji), head = safe.slice(0, safe.indexOf("\n…"));
 assert.ok(safe.length <= MAX_FINDING_TEXT); assert.equal(head.length % 2, 0); assert.doesNotMatch(head, /[\uD800-\uDBFF]$/);
});
