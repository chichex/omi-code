// #115: con Review por personas en GitHub, sólo son hallazgos los comentarios de los revisores configurados.
// Las notas que OMI deja en el PR (lo que decidió sola) y los comentarios de otros no traban la cadena hasta Land.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Workflow } from "../src/harness/model.ts";
import type { LifecycleConfig } from "../src/harness/lifecycle-config.ts";
import { autonomyComment } from "../src/tui/development-autonomy.ts";
import { autoContinuity, continuityFixture } from "./helpers/lifecycle-continuity.ts";

// Todo automático: continuidad y modos en auto, y las tres reglas de #115 sin frenar.
const rules = { dudas: "decidir", rendirse: "seguir", incierta: "repetir" } as const;
const allAuto = (block: LifecycleConfig) => { block.continuity = { ...autoContinuity }; block.review.mode = "auto"; block.land.mode = "auto"; };
function enabled(state: Workflow) {
 assert.ok(state.version === 2 && state.lifecycle.status === "enabled", "el host adoptó el PR recién publicado");
 return state.lifecycle;
}

test("Todo automático: la nota de OMI en el PR y el comentario de quien no revisa no traban la cadena; llega a Land y mergea", async t => {
 const { f, gh, head } = await continuityFixture(t, { rules, change: allAuto });
 gh.comments.push({ id: 701, login: "author", body: autonomyComment("autonomy:7", "Siguió sin preguntar") });
 gh.comments.push({ id: 702, login: "mallory", body: "Yo no mergearía esto todavía" });
 gh.reviews.push({ id: 601, login: "ada", state: "APPROVED", commit_id: head, body: "" });
 await f.command("pr");
 const state = await f.state(), s = enabled(state);
 assert.deepEqual(s.ledger, [], "ni la nota de OMI ni el comentario de mallory son hallazgos");
 assert.equal(gh.pull.merged, true, "llega a Land y mergea");
});
