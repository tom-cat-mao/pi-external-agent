# Prebuilt pi package and releases

Distributed via git refs, not npm; prebuilt channels need no local build. Requires pi ≥ 0.85 and target agent CLIs installed separately.

## Install channels

- **Pinned prebuilt** (recommended fixed version): `pi install git:github.com/tom-cat-mao/pi-external-agent@pi-v0.13.0`. `pi-vX.Y.Z` tags release commits on `pi-package` holding only prebuilt files: `package.json` (`pi.extensions: ["./dist/index.js"]`, zero `dependencies`/`devDependencies`/`scripts`), ESM bundle `dist/index.js`, `skills/`, `templates/`, `hooks/`, READMEs, `LICENSE`; zero `.ts` files. Git-install `npm install --omit=dev --legacy-peer-deps` thus installs nothing and runs no scripts.
- **Rolling prebuilt**: `pi install git:github.com/tom-cat-mao/pi-external-agent@pi-package` tracks the latest prebuilt commit; update via `pi update --extensions`.
- **Source tag or branch**: `pi install git:github.com/tom-cat-mao/pi-external-agent@v0.13.0` (tag on `main`) or `@main`. `main` keeps `pi.extensions: ["./src/index.ts"]`; pi compiles TS in memory (no local build) but loads source, not prebuilt JS. Pick `@pi-vX.Y.Z`/`@pi-package` for prebuilt JS; `@vX.Y.Z` pins inspectable source.

`.tgz`/`.sha256` Release assets are convenience downloads/checksums only, never `pi install` sources: pi treats bare URLs as git sources, not tarballs.

## Upgrade and switching channels

`pi update --extensions` moves `@pi-package`, never tag pins (`pi-v*`, `v*`); pi reconciles to the configured tag ref. Upgrade a pin via remove + install:

```bash
pi remove git:github.com/tom-cat-mao/pi-external-agent@pi-v0.13.0
pi install git:github.com/tom-cat-mao/pi-external-agent@pi-v<new>
```

Switch channels (`@v0.11.0`/`@main` → `@pi-v0.13.0`) via `pi remove <old-source>` then `pi install <new-source>`, checked by `pi list` (bare git URL removes old unpinned installs). Keeping both duplicates tools.

## Cutting a release

1. PR to `main`: bump `package.json` `version` and `package-lock.json` root versions, update both READMEs' `@pi-v<old>` examples to `@pi-v<new>`, commit `release: vX.Y.Z`, merge.
2. `git tag vX.Y.Z && git push origin vX.Y.Z` on that commit, or run `release.yml` `workflow_dispatch` with input `tag` for an existing tag (publish/backfill).
3. Local checks: `npm run build:pi-package` then `npm run smoke:pi-package -- --dir dist-pi-package`. Output `dist-pi-package/` is gitignored (`rm -rf dist-pi-package` cleans; script allows only top-level `dist*` repo dirs or temp dirs outside).

## Tags and branch ownership

- `vX.Y.Z` (`v*`): human-pushed source tag on `main`, sole `release.yml` trigger (no `pi-release-*` tags). Must equal `v${package.json.version}` or publishing aborts.
- `pi-vX.Y.Z`: auto-created install tag on the release commit on `pi-package`, never a source commit. Immutable: moving an existing tag to a different tree fails.
- `pi-package`: auto-published install branch; never edit/force-push.

## Release workflow and verification

`release.yml` has `permissions: contents: write` and concurrency group `pi-package-release` (`cancel-in-progress: false`), serializing runs.

1. `actions/checkout@v7` (`fetch-depth: 0`, `ref` = input `tag`/`github.ref`), `actions/setup-node@v7` (Node 22, npm cache), `npm ci`.
2. Validate `vX.Y.Z` format, `TAG === v${package.json.version}`, tag commit; output `tag`, `version`, `install_tag`.
3. Run `npm run typecheck` and full `node --test "test/**/*.test.ts"` (bundle unit tests + real-pi offline smoke).
4. `scripts/build-pi-package-release.mjs` builds `dist-pi-package/` (committed on `pi-package`): esbuild single-file ESM `dist/index.js` externalizing host peers (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-ai`, `@earendil-works/pi-tui`, `typebox` stay `"*"` peerDependencies supplied by pi's loader, never bundled).
5. Pre-push smoke (`scripts/smoke-pi-package-release.mjs --dir dist-pi-package`): structure; bundle load with stubbed host imports (tools, commands, `resources_discover` SKILL.md and builtin template paths); local git checkout, offline `npm install --omit=dev --legacy-peer-deps`, rolling/pinned check; real pi (devDep `@earendil-works/pi-coding-agent` run via `node dist/bundle/cli.js`, not global `pi`) with temp `PI_CODING_AGENT_DIR` running install, `pi list`, RPC `get_commands` and `prompt` of `/external_agent_stats`, `/external_agent_fleet` with no LLM/API key (asserts `notify`, zero `agent_start`); cleans up.
6. `npm pack --pack-destination` to external temp dir: `pi-external-agent-<version>.tgz` + `.sha256`.
7. Publish in temp git dir (`gh auth setup-git` with `GITHUB_TOKEN`): commit staged tree atop `origin/pi-package` (or orphan root) only when changed; push `HEAD:refs/heads/pi-package` fast-forward only. Existing remote `pi-v<version>` must match tree (else fail early); otherwise push annotated tag after branch. Verify remote tip SHA.
8. Ensure Release `v<version>` via `gh release create "$TAG" --generate-notes --verify-tag` (`--latest` on `push` only), append install block if `<!-- pi-package-install -->` absent, upload `.tgz`/`.sha256` (`--clobber`), write `GITHUB_STEP_SUMMARY`.

Re-runs (`gh run rerun`/`workflow_dispatch`) skip unchanged branch commits, accept matching tags, reuse Releases and `--clobber` assets; different content under an existing tag fails — bump version.

## See also

[architecture.md](architecture.md) (dispatch/receipts) · [capabilities.md](capabilities.md) (archive/verify/templates) · [prompt-surface.md](prompt-surface.md) (tool text)
