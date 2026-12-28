/**
 * Build the self-contained, prebuilt JavaScript Pi package for the `pi-package`
 * release branch and `pi-v<version>` install tags.
 *
 * Produces a clean directory whose root IS a ready-to-install Pi package:
 *   package.json          (pi.extensions -> ./dist/index.js, no dependencies/scripts)
 *   dist/index.js         (single-file ESM bundle of src/, host peer imports external)
 *   skills/               (SKILL.md advertised via resources_discover)
 *   templates/            (5 builtin task templates)
 *   hooks/                (codebuddy-readonly.js PreToolUse hook)
 *   README.md, README.zh-CN.md, LICENSE
 *
 * Why single-file `dist/index.js`:
 * - src/index.ts, src/adapters.ts and src/templates.ts all locate assets at
 *   `../skills`, `../hooks`, `../templates` relative to their own module URL.
 *   Every one of those three modules sits directly in src/ (one level below repo
 *   root). Bundling them into `<pkg>/dist/index.js` keeps `import.meta.url` one
 *   level below the staged package root, so all three paths stay exact.
 * - One file means /reload re-evaluates the whole extension with no stale ESM
 *   child-module cache.
 * - Host-provided peers stay external: pi's extension loader resolves them via
 *   its own aliases/virtual modules without npm install.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const HOST_PEERS = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-ai", "@earendil-works/pi-tui", "typebox"];
const BUILTIN_TEMPLATE_NAMES = ["board-entry", "evidence-research", "relay-envelope", "review-report", "verify-report"];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
export const defaultRepoRoot = path.resolve(scriptDir, "..");
export const defaultOutDir = path.join(defaultRepoRoot, "dist-pi-package");

/** Refuse paths that could wipe source, repo, home, or filesystem root. */
export function assertSafeOutputDir(outDir, repoRoot = defaultRepoRoot) {
	if (typeof outDir !== "string" || outDir.trim() === "") {
		throw new Error("Output directory must be a non-empty path");
	}
	const resolved = path.resolve(outDir);
	const root = path.resolve(repoRoot);
	const forbidden = new Set([path.parse(resolved).root, root, path.resolve(os.homedir()), path.resolve(scriptDir)]);
	for (const dir of forbidden) {
		if (resolved === dir) throw new Error(`Refusing unsafe output directory: ${resolved}`);
	}
	// Never wipe an ancestor of the repo (e.g. /Users/tomcat or /Users/tomcat/pi-work).
	if (root.startsWith(`${resolved}${path.sep}`)) {
		throw new Error(`Refusing output directory containing the repository: ${resolved}`);
	}
	// Inside the repo only a top-level dist* directory is allowed (never src/test/scripts/.git).
	if (resolved.startsWith(`${root}${path.sep}`)) {
		const rel = path.relative(root, resolved);
		if (!/^dist[^/]*$/.test(rel)) {
			throw new Error(`Inside the repository only top-level dist* output directories are allowed, got: ${rel}`);
		}
	}
	return resolved;
}

function collectFiles(dir, base = dir) {
	const out = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) out.push(...collectFiles(full, base));
		else if (entry.isFile()) out.push(path.relative(base, full));
	}
	return out.sort();
}

function compact(entries) {
	return Object.fromEntries(Object.entries(entries).filter(([, v]) => v !== undefined));
}

/** Build the staged prebuilt package into `outDir`. Exported for tests. */
export async function buildPiPackage({ outDir = defaultOutDir, repoRoot = defaultRepoRoot } = {}) {
	const root = path.resolve(repoRoot);
	const target = assertSafeOutputDir(outDir, root);
	const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
	if (typeof rootPkg.version !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(rootPkg.version)) {
		throw new Error(`package.json version must be semver, got ${String(rootPkg.version)}`);
	}

	fs.rmSync(target, { recursive: true, force: true });
	fs.mkdirSync(path.join(target, "dist"), { recursive: true });

	const result = await build({
		entryPoints: [path.join(root, "src/index.ts")],
		bundle: true,
		outfile: path.join(target, "dist/index.js"),
		platform: "node",
		format: "esm",
		target: "node22.19",
		external: [...HOST_PEERS],
		metafile: true,
		sourcemap: false,
		minify: false,
		legalComments: "none",
	});

	// Fail closed if bundling pulled in a host peer or left any unexpected bare external.
	for (const [outName, meta] of Object.entries(result.metafile.outputs)) {
		for (const imp of meta.imports ?? []) {
			if (!imp.external) continue;
			if (imp.path.startsWith("node:")) continue;
			if (HOST_PEERS.includes(imp.path)) continue;
			throw new Error(`Unexpected external import "${imp.path}" (kind ${imp.kind}) in ${outName}`);
		}
	}
	for (const [inputPath] of Object.entries(result.metafile.inputs)) {
		if (/node_modules\/(?:@earendil-works\/|typebox\/)/.test(inputPath)) {
			throw new Error(`Host-provided peer was bundled instead of kept external: ${inputPath}`);
		}
	}

	const entryJs = fs.readFileSync(path.join(target, "dist/index.js"), "utf8");
	if (entryJs.trim().length === 0) throw new Error("Built dist/index.js is empty");

	for (const dir of ["skills", "templates", "hooks"]) {
		fs.cpSync(path.join(root, dir), path.join(target, dir), { recursive: true });
	}
	for (const file of ["README.md", "README.zh-CN.md", "LICENSE"]) {
		fs.copyFileSync(path.join(root, file), path.join(target, file));
	}

	const peerDependencies = {};
	for (const peer of HOST_PEERS) {
		peerDependencies[peer] = "*";
	}

	const stagedPkg = compact({
		name: rootPkg.name,
		version: rootPkg.version,
		description: rootPkg.description,
		type: "module",
		license: rootPkg.license,
		keywords: [...new Set([...(Array.isArray(rootPkg.keywords) ? rootPkg.keywords : []), "pi-package"])],
		repository: rootPkg.repository,
		homepage: rootPkg.homepage,
		bugs: rootPkg.bugs,
		engines: rootPkg.engines,
		files: ["dist", "skills", "templates", "hooks", "README.md", "README.zh-CN.md", "LICENSE"],
		main: "./dist/index.js",
		pi: { extensions: ["./dist/index.js"] },
		peerDependencies,
	});
	// Deliberately no dependencies, devDependencies or scripts: pi's git install runs
	// `npm install --omit=dev --legacy-peer-deps` which becomes a zero-install no-op and
	// never runs lifecycle scripts on a user's machine.
	fs.writeFileSync(path.join(target, "package.json"), `${JSON.stringify(stagedPkg, null, 2)}\n`);

	const allFiles = collectFiles(target);
	const tsFiles = allFiles.filter((f) => /\.(?:ts|tsx|mts|cts)$/.test(f));
	if (tsFiles.length > 0) throw new Error(`Staged package must not contain TypeScript sources: ${tsFiles.join(", ")}`);
	for (const required of [
		"dist/index.js",
		"skills/external-agent/SKILL.md",
		"hooks/codebuddy-readonly.js",
		...BUILTIN_TEMPLATE_NAMES.map((n) => `templates/${n}.md`),
	]) {
		if (!fs.existsSync(path.join(target, required))) throw new Error(`Missing required staged file: ${required}`);
	}

	return { outDir: target, version: stagedPkg.version, entryPath: path.join(target, "dist/index.js"), files: allFiles };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2);
	let outDir = defaultOutDir;
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--out") {
			outDir = args[++i];
			if (!outDir) throw new Error("--out requires a directory path");
		} else {
			throw new Error(`Unknown argument: ${args[i]}`);
		}
	}
	buildPiPackage({ outDir })
		.then((info) => {
			console.log(`Built prebuilt Pi package v${info.version} at ${info.outDir} (${info.files.length} files, entry ${info.entryPath})`);
		})
		.catch((err) => {
			console.error(err instanceof Error ? err.stack || err.message : String(err));
			process.exitCode = 1;
		});
}
