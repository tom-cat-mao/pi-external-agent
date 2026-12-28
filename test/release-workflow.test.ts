import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { parse as parseYaml } from "yaml";

const raw = fs.readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const doc = parseYaml(raw) as Record<string, any>;
const on = doc.on ?? doc[true];
const jobs = doc.jobs as Record<string, any>;
const jobNames = Object.keys(jobs);
assert.equal(jobNames.length, 1, "release workflow should define a single release job");
const job = jobs.release;
const steps = job.steps as Array<Record<string, any>>;
const runs = steps.filter((s) => typeof s.run === "string");

function stepIndex(predicate: (s: Record<string, any>) => boolean, label: string): number {
	const idx = steps.findIndex(predicate);
	assert.ok(idx >= 0, `expected to find step: ${label}`);
	return idx;
}

test("workflow triggers only on v* tags and required workflow_dispatch tag input", () => {
	assert.ok(Array.isArray(on.push.tags) && on.push.tags.includes("v*"));
	for (const tag of on.push.tags) {
		assert.ok(!String(tag).includes("pi-release-*"), "pi-release-* must never be a trigger tag");
	}
	assert.ok(!raw.includes("pi-release-"), "no pi-release-* trigger or tag namespace anywhere");
	const input = on.workflow_dispatch.inputs.tag;
	assert.equal(input.required, true);
	assert.equal(input.type, "string");
});

test("permissions and fixed job concurrency serialise pi-package pushes", () => {
	const permissions = doc.permissions ?? job.permissions;
	assert.equal(permissions.contents, "write");
	assert.equal(typeof job.concurrency.group, "string");
	assert.ok(job.concurrency.group.length > 0);
	assert.ok(!job.concurrency.group.includes("github.ref"), "concurrency group must not vary per ref");
	assert.ok(!job.concurrency.group.includes("tag"), "concurrency group must not vary per tag");
	assert.equal(job.concurrency["cancel-in-progress"], false);
});

test("checkout and setup-node versions and options", () => {
	const checkout = steps.find((s) => s.uses === "actions/checkout@v7");
	assert.ok(checkout, "uses actions/checkout@v7");
	assert.equal(checkout.with["fetch-depth"], 0);
	assert.ok(String(checkout.with.ref).includes("inputs.tag || github.ref"));

	const setupNode = steps.find((s) => s.uses === "actions/setup-node@v7");
	assert.ok(setupNode, "uses actions/setup-node@v7");
	assert.equal(Number(setupNode.with["node-version"]), 22);
	assert.equal(setupNode.with.cache, "npm");
});

test("gates, build and smoke all run before any push and release upload", () => {
	const npmCi = stepIndex((s) => s.run?.trim() === "npm ci", "npm ci");
	const typecheck = stepIndex((s) => s.run?.includes("typecheck"), "typecheck");
	const tests = stepIndex((s) => s.run?.includes("--test"), "tests");
	const build = stepIndex((s) => s.run?.includes("build-pi-package-release.mjs"), "build script");
	const smoke = stepIndex((s) => s.run?.includes("smoke-pi-package-release.mjs"), "smoke script");
	const publish = stepIndex((s) => s.run?.includes("refs/heads/pi-package"), "pi-package publish");
	const releaseCreate = stepIndex((s) => s.run?.includes("gh release create"), "release create");
	const releaseUpload = stepIndex((s) => s.run?.includes("gh release upload"), "release upload");

	for (const gate of [npmCi, typecheck, tests, build, smoke]) {
		assert.ok(gate < publish, "all gates, build and smoke must precede branch/tag pushes");
	}
	assert.ok(build < smoke && smoke < releaseCreate, "build and smoke must precede GitHub Release creation");
	assert.ok(releaseCreate <= releaseUpload, "release creation must not follow asset upload step");
	const releaseRun: string = steps[releaseUpload].run;
	assert.ok(releaseRun.indexOf("gh release create") < releaseRun.indexOf("gh release upload"));
	assert.ok(smoke < releaseUpload);
});

test("tag values flow through env and never interpolate github.event in run scripts", () => {
	const target = steps.find((s) => s.id === "target");
	assert.ok(target, "target step exists");
	assert.equal(target.env.INPUT_TAG, "${{ inputs.tag || github.ref_name }}");
	for (const s of runs) {
		assert.ok(!s.run.includes("${{ github.event"), "never interpolate github.event into run scripts");
		assert.ok(!s.run.includes("${{ github.ref_name }}"), "pass github.ref_name via env INPUT_TAG");
	}
	for (const s of runs) {
		assert.equal(s.shell, "bash", `step ${s.name ?? s.run.slice(0, 20)} must use shell: bash`);
	}
});

test("prebuilt branch/tag safety, assets and release notes contract", () => {
	assert.ok(!/--force|git\s+push\s+-f\b|push\s+--force/.test(raw), "force push is forbidden");
	assert.ok(raw.includes("refs/heads/pi-package"));
	assert.ok(raw.includes("pi-v"));
	assert.ok(raw.includes("git:github.com/"));
	assert.ok(raw.includes("cancel-in-progress: false"));
	assert.ok(raw.includes("gh release create"));
	assert.ok(raw.includes("gh release upload"));
	assert.ok(raw.includes("--clobber"));
	assert.ok(raw.includes("--generate-notes"));
	assert.ok(raw.includes("--verify-tag"));
	assert.ok(raw.includes("pi-package-install"));
	assert.ok(raw.includes(".sha256"));

	const publish = steps[stepIndex((s) => s.run?.includes("refs/heads/pi-package"), "pi-package publish")];
	const publishRun: string = publish.run;
	assert.ok(publishRun.includes("cd \"$WORK\""), "tag creation runs inside temp dir, not source checkout");
	assert.ok(publishRun.includes('git tag -a "$INSTALL_TAG"'));
	assert.ok(!publishRun.includes('git tag -a "$INSTALL_TAG" "$TAG"'));
	assert.ok(!raw.includes("refs/tags/pi-release"));
});

test("workflow YAML parses into non-empty steps array", () => {
	assert.ok(Array.isArray(steps) && steps.length > 0);
});
