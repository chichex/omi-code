// D: cada Review de OMI (GHA o local) deja un comentario legible en el PR: qué abre ronda y qué queda anotado.
import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLifecycleConfig, lifecycleHash } from "../src/harness/lifecycle-config.ts";
import * as life from "../src/harness/lifecycle-state.ts";
import { recordLifecycleReview, type ReviewFinding } from "../src/harness/lifecycle-review-facts.ts";
import { omiAuthored, reviewerFinding } from "../src/harness/github-findings.ts";
import { REVIEW_MARKER, latestReviewOperation, reviewComment } from "../src/harness/review-comment.ts";
import { shorten } from "../src/harness/words.ts";

const at = "2026-01-01T00:00:00Z", repo = "acme/app", head = `abc1234${"0".repeat(33)}`, base = "a".repeat(40);
type Lifecycle = ReturnType<typeof life.initializeLifecycle>;
function lifecycle(kind: "gha" | "local" | "github" = "gha"): Lifecycle {
 const block = defaultLifecycleConfig(repo, "main");
 if (kind === "gha") block.review.provider = { kind: "gha", workflow: "claude-review.yml", ref: "main", contract: "omi-review-v1" };
 if (kind === "github") block.review.provider = { kind: "github", reviewers: ["ada"] };
 const pin = { key: { kbUrl: "https://kb.example.test/mcp", product: "app", repo }, accepted: { block, blockHash: lifecycleHash(block), docId: "pin", author: "Ada", date: at, acceptedAt: at } };
 const s = life.initializeLifecycle({ workflowId: "root", issue: 42, repo }, pin);
 return life.bindLifecycleSubject(s, { id: "subject", repo, number: 42, branch: "feat/work", base: "main", headSha: head, baseSha: base, contentHash: "c".repeat(64), mergedSha: null }, { id: "adopt", source: "person", at });
}
/** Una Review del sujeto actual: confirmada con su resultado y, si salió bien, con sus hallazgos ingeridos. */
function review(s: Lifecycle, id: string, findings: ReviewFinding[], outcome: "succeeded" | "failed" = "succeeded", retryOf: string | null = null): Lifecycle {
 const subjectId = s.currentSubject!;
 let next = life.reserveLifecycleOperation(s, { id, key: id, kind: "review", subjectId, targetId: null, correlationId: `${id}-correlation`, retryOf }, { id: `${id}-decision`, kind: "review", subjectId, targetId: null, configHash: s.pinHash, source: "person", at }, "process", at);
 next = life.confirmLifecycleOperation(next, { operationId: id, correlationId: `${id}-correlation`, subjectId, targetId: null, externalId: id, verifiedSubjectId: subjectId, outcome, at });
 return outcome === "succeeded" ? recordLifecycleReview(next, { operationId: id, provider: "gha", at, findings, checks: [], approval: { reviewer: "claude-review.yml", state: findings.length ? "changes-requested" : "approved", externalId: id } }) : next;
}
const finding = (externalId: string, severity: ReviewFinding["severity"], text: string): ReviewFinding => ({ externalId, severity, text, resolved: false, outdated: false });

// El código del reviewer se ve como código (prose de #127); lo demás, escapado. El pipe se escapa también dentro del código.
test("D: el comentario separa lo que se corrige de lo anotado, con severidad y texto escapado de cada hallazgo", () => {
 const words = Array.from({ length: 40 }, (_, i) => `palabra${i}`).join(" ");
 const s = review(lifecycle(), "review:1", [
  finding("M1", "medium", "Con la lista vacía devuelve `undefined` | avisar a @ada"),
  finding("L1", "low", "Renombrar la variable"),
  finding("C1", "critical", "Se filtra el token\nen el log"),
  finding("L2", "low", words),
 ]);
 const comment = reviewComment(s, "review:1");
 assert.ok(comment);
 assert.deepEqual({ id: comment.id, number: comment.number, title: comment.title }, { id: "review:1", number: 42, title: "Review 1 de OMI" });
 assert.equal(comment.body, [
  "<!-- omi-development:review id=review:1 -->",
  "**Review 1 de OMI · HEAD abc1234**",
  "",
  "2 a corregir, 2 anotados.",
  "",
  "**A corregir** (abren una ronda de corrección)",
  "",
  "| Severidad | Hallazgo |",
  "|---|---|",
  "| critical | Se filtra el token en el log |",
  "| medium | Con la lista vacía devuelve `undefined` \\| avisar a `@ada` |",
  "",
  "**Anotados** (severidad baja, no abren ronda)",
  "",
  "| Severidad | Hallazgo |",
  "|---|---|",
  "| low | Renombrar la variable |",
  `| low | ${shorten(words, 200)} |`,
 ].join("\n"));
 assert.match(shorten(words, 200), /^palabra0 palabra1 .* palabra\d+…$/, "cortado en límite de palabra, con «…»");
 assert.equal(REVIEW_MARKER.exec(comment.body)?.[1], "review:1", "el marcador identifica la Review");
 assert.equal(omiAuthored(comment.body), true, "es una nota de OMI");
 assert.equal(reviewerFinding(["author"], "author", comment.body), false, "aunque la publique una cuenta que revisa, no vuelve como hallazgo");
});

test("D: sin hallazgos lo dice en una línea; sólo low, sólo anotados; la numeración cuenta las Reviews que salieron bien", () => {
 const empty = reviewComment(review(lifecycle("local"), "review:1", []), "review:1");
 assert.equal(empty?.body, "<!-- omi-development:review id=review:1 -->\n**Review 1 de OMI · HEAD abc1234**\n\nSin hallazgos.");
 const failedFirst = review(review(lifecycle(), "review:1", [], "failed"), "review:2", [finding("L1", "low", "Renombrar")], "succeeded", "review:1");
 const low = reviewComment(failedFirst, "review:2");
 assert.equal(low?.title, "Review 1 de OMI", "la fallida no cuenta");
 assert.match(low?.body ?? "", /\n\n1 anotado\.\n\n\*\*Anotados\*\* \(severidad baja, no abren ronda\)\n/);
 assert.doesNotMatch(low?.body ?? "", /A corregir/);
 assert.equal(reviewComment(failedFirst, "review:1"), null, "una Review fallida no se anota");
 assert.equal(latestReviewOperation(failedFirst), "review:2", "la última que salió bien en el HEAD actual");
 // Otro HEAD, otra Review: es la segunda.
 const next = life.bindLifecycleSubject(failedFirst, { id: "subject2", repo, number: 42, branch: "feat/work", base: "main", headSha: "d".repeat(40), baseSha: base, contentHash: "e".repeat(64), mergedSha: null }, { id: "adopt2", source: "person", at });
 assert.equal(latestReviewOperation(next), undefined, "en el HEAD nuevo todavía no hay Review");
 const second = review(next, "review:3", [finding("U1", "unknown", "No se sabe si rompe")]);
 assert.match(reviewComment(second, "review:3")?.body ?? "", /^\S+ \S+ id=review:3 -->\n\*\*Review 2 de OMI · HEAD ddddddd\*\*\n\n1 a corregir\.\n/);
});

test("D: con Review por GitHub no hay comentario: los de los revisores ya están en el PR", () => {
 const s = review(lifecycle("github"), "review:1", [finding("L1", "low", "Renombrar")]);
 assert.equal(reviewComment(s, "review:1"), null);
 assert.equal(reviewComment(s, "otra"), null, "una operación que no existe tampoco");
});

test("D: muchos hallazgos: hasta 20 filas y «y N más» por sección", () => {
 const many = [...Array.from({ length: 18 }, (_, i) => finding(`M${i}`, "medium", `Bug ${i}`)), ...Array.from({ length: 7 }, (_, i) => finding(`L${i}`, "low", `Nombre ${i}`))];
 const body = reviewComment(review(lifecycle(), "review:1", many), "review:1")?.body ?? "";
 assert.equal(body.split("\n").filter(line => /^\| (medium|low) \|/.test(line)).length, 20);
 assert.match(body, /\n\n18 a corregir, 7 anotados\.\n/);
 assert.match(body, /\| low \| Nombre 1 \|\n\ny 5 más$/, "los 5 anotados que no entran se cuentan");
 assert.doesNotMatch(body, /Nombre 2/);
});

// Un hallazgo largo cortado dentro de un span de código lo cierra después de «…»: si no, el backtick suelto se vería escapado.
test("D: un hallazgo largo cortado dentro de código lo cierra; un pipe en el código no rompe la tabla", () => {
 const long = `Falla \`npm run test -- --grep ${Array.from({ length: 60 }, (_, i) => `caso${i}`).join(" ")}\` en CI`;
 const body = reviewComment(review(lifecycle(), "review:1", [finding("L1", "low", long), finding("L2", "low", "Separar con `a|b` y no con `;`")]), "review:1")?.body ?? "";
 const rows = body.split("\n").filter(line => line.startsWith("| low |"));
 assert.match(rows[0]!, /^\| low \| Falla `npm run test -- --grep caso0 caso1 [^`|]*…` \|$/, "el span queda cerrado");
 assert.ok(rows[0]!.length <= "| low |  |".length + 200, "dentro del tope");
 assert.equal(rows[1], "| low | Separar con `a\\|b` y no con `;` |", "GitHub muestra a|b como código y la fila sigue con dos celdas");
});
