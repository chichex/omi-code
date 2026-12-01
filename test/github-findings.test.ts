import assert from "node:assert/strict";
import { test } from "node:test";
import { omiAuthored, reviewerFinding } from "../src/harness/github-findings.ts";
import { autonomyComment } from "../src/tui/development-autonomy.ts";

test("omiAuthored reconoce el marcador de OMI sólo al inicio del cuerpo y cerrado", () => {
 assert.equal(omiAuthored(autonomyComment("autonomy:1", "Siguió sin rondas")), true, "lo que decidió sola");
 assert.equal(omiAuthored("<!-- omi-development:pausa -->\nPausado"), true, "cualquier nota con el marcador");
 assert.equal(omiAuthored("Cito: <!-- omi-development:autonomy id=autonomy:1 -->"), false, "citarlo en el medio no lo vuelve de OMI");
 assert.equal(omiAuthored("<!-- omi-development:autonomy id=autonomy:1\n-->"), false, "un marcador sin cerrar en su línea no es de OMI");
 assert.equal(omiAuthored("<!-- otra herramienta -->\nHola"), false);
});

test("reviewerFinding: sólo un revisor configurado, sin distinguir mayúsculas, y nunca una nota de OMI", () => {
 assert.equal(reviewerFinding(["ada"], "Ada", "Falta el caso 3"), true);
 assert.equal(reviewerFinding(["Ada"], "ada", "Falta el caso 3"), true);
 assert.equal(reviewerFinding(["ada"], "mallory", "Falta el caso 3"), false);
 assert.equal(reviewerFinding(["ada"], null, "Falta el caso 3"), false, "sin autor no hay revisor");
 assert.equal(reviewerFinding(["ada"], "ada", autonomyComment("autonomy:1", "x")), false);
 assert.equal(reviewerFinding([], "ada", "Falta el caso 3"), false, "sin revisores (local/GHA) no hay hallazgos de GitHub");
});
