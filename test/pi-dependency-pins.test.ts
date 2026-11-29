import assert from "node:assert/strict";
import { test } from "node:test";
import manifest from "../package.json" with { type: "json" };
import lock from "../package-lock.json" with { type: "json" };

const packages = ["@earendil-works/pi-agent-core", "@earendil-works/pi-ai", "@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"] as const;
const version = manifest.dependencies["@earendil-works/pi-coding-agent"];

test(`los cuatro paquetes directos de Pi usan ${version} exacta en el manifiesto y el lockfile`, () => {
	assert.match(version, /^\d+\.\d+\.\d+$/);
	for (const name of packages) {
		assert.equal(manifest.dependencies[name], version, name);
		assert.equal(lock.packages[""].dependencies[name], version, name);
		assert.equal(lock.packages[`node_modules/${name}`].version, version, name);
	}
});
