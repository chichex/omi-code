// #115: lo que OMI decide sola queda en el estado y, antes del PR, en el cuerpo del PR draft.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorkflow } from "../src/harness/state.ts";
import { parseWorkflow, sourceHash } from "../src/harness/model.ts";
import { markAutonomyNoted, recordAutonomy } from "../src/harness/autonomy.ts";
import { renderWorkflowArtifact } from "../src/harness/pr-body.ts";
import { autonomyComment } from "../src/tui/development-autonomy.ts";

const work = () => createWorkflow({ number: 7, title: "Pedido", body: "Cuerpo", url: "https://github.com/acme/app/issues/7", hash: sourceHash("Pedido", "Cuerpo") }, { root: "/r", commonDir: "/r/.git", branch: "feat", baseCommit: "a".repeat(40) }, "w", "2026-12-01T00:00:00Z");

test("una decisión autónoma se registra una vez, valida el esquema y va a la vista en el cuerpo del PR", () => {
	const before = work();
	assert.doesNotMatch(renderWorkflowArtifact(before), /Decisiones que tomó OMI/, "sin decisiones el cuerpo queda igual");
	const input = { brake: "inference", rule: "dudas", choice: "usar la opción recomendada «npm»", detail: "Confianza 60: ¿qué gestor de paquetes?" } as const;
	let state = recordAutonomy(before, input, "2026-12-01T00:00:01Z");
	state = recordAutonomy(state, input, "2026-12-01T00:00:02Z");
	assert.equal(state.autonomy?.length, 1, "la misma decisión en la misma etapa no se duplica");
	parseWorkflow(JSON.stringify(state));
	const body = renderWorkflowArtifact(state);
	assert.match(body, /## Decisiones que tomó OMI/);
	assert.match(body, /Inferencia sin confirmar \(Dudas: decidir solo\): usar la opción recomendada/);
	assert.equal(markAutonomyNoted(state, "autonomy:1").autonomy?.[0]?.noted, true);
	assert.match(autonomyComment("autonomy:1", "<script>"), /^<!-- omi-development:autonomy id=autonomy:1 -->\n\*\*OMI decidió sola\*\* · &lt;script&gt;/);
});
