# OpenDesign TV Skill Marketplace Architecture & Publishing Guide

OpenDesign TV's Skill Marketplace delivers native creative playbooks (`SKILL.md` + optional `references/*.md`) bound to OpenDesign TV's Headless MCP tools and curated model stack (`shared/model-presets.ts`). It follows a static R2/CDN + `catalog.json` distribution architecture with strict integrity verification and offline fallback.

## 1. Dual-Mode Catalog Resolution (`repository` / `hosted`)

Packaged **Prod** desktops read the [hosted main catalog](https://releases.open-design.ai/open-tv/skills/main/catalog.json). The Electron sidecar marks packaged runs with `OPENTV_DESKTOP_PACKAGED=1`. It keeps custom skills, disabled IDs and local installation targets enabled. The desktop ignores catalog URL overrides and accepts only the release mirror's `/open-tv/skills/objects/<sha256>` objects. Redirects are blocked.

Source checkouts and unpackaged desktop development use the repository by default. Set `OPENTV_SKILLS_SOURCE=repository` to force local reads even in a package. [Test](../desktop/README.md) has no release mirror and always uses bundled skills. Outside a packaged desktop, `OPENTV_SKILLS_SOURCE=hosted` or `OPENTV_SKILLS_CATALOG_URL` still selects a hosted catalog when a release mirror is available.

### Reading and verifying a desktop catalog

Server startup does not wait for the catalog. The first automatic read in a packaged Prod app allows **1.5 seconds** for the hosted response. Concurrent automatic reads share the request. A manual refresh has its own request and deadline, even during initial loading. The app keeps the result, including any fallback, in memory for five minutes. A manual sync or `GET /api/skills?refresh=true` bypasses that cache and allows up to 12 seconds for a fresh request on slower networks.

Inspect `source.mode` in `GET /api/skills` on the local sidecar (see `origin` in `~/.opentv/runtime.json`). The app tries these sources in order.

1. `hosted` indicates a validated live response. Check `source.catalogUrl` and `source.catalogVersion`.
2. `cached` indicates the last usable snapshot for that URL under `~/.opentv/skills-cache/catalog-<url-hash>.json`.
3. `bundled-fallback` indicates the packaged `app-server/skills/catalog.json`. Even the first offline launch includes the full bundled collection.

Both fallback modes set `source.stale` and report the reason in `source.warning`. A manual refresh tells the user which fallback is on screen. When requests overlap, the marketplace compares `source.generatedAt` and prefers a live response on a matching revision. A successful automatic read can replace a manual fallback and clear its notification. A local-only run reports `repository`.

The desktop compares each live revision against the newer of the bundle and the valid disk snapshot. The comparison and disk update run under a per-catalog lock after the network request finishes. A later `generatedAt` wins. Ties require matching versions and skill entries because historical catalogs reused timestamps. Commit IDs and content hashes cannot establish chronological order. A late response cannot undo a successful refresh.

Use a valid ISO timestamp with an explicit time zone. Repository checks and desktop reads of downloaded or cached revisions reject times over five minutes ahead of the local clock. This allows minor clock drift. The bundled copy remains readable offline even if the device clock is behind. The desktop records the verification time in each new snapshot. If the clock moves backward, the app may temporarily hide the snapshot, but still uses its verified revision to block older writes. Legacy snapshots without a verification time must pass the current clock check. If the catalog hash changes, `skills:sync` fails without writing until the system clock is later than the previous revision. Check the clock before retrying.

Files are checked against the selected manifest's SHA-256. The desktop checks its object cache and matching bundled bytes before downloading, so unchanged covers and skill files work offline. Downloads have a 12-second timeout and must pass the digest check before caching or installation. A new file unavailable in either local source requires connectivity.

Each installation uses a single catalog revision for all files. The target's `opentv-install.json` records the origin, repository root, app version and, for catalog skills, the revision and generation time. A hosted installation stays under marketplace control across restarts and app upgrades, including older markers with only `origin: "hosted"`. Use the marketplace to install a new revision. MCP startup continues updating bundled installations. Explicit forced MCP setup can reinstall the bundled copy.

## 2. Skill Package & Execution Boundary Contract

Every skill in `skills/catalog.json` declares:
- **Track (`category`)**: 7 categories (`film-directing`, `short-drama`, `comic-anime`, `commercial`, `gaming-pv`, `music-mv`, `workflow-ops`).
- **Execution & Cost Boundary (`executionBoundary` & `triggersGenerationCost`)**:
  - `plan-only`: Text/table/prompt deliverable only (`$0`). Never mutates canvas or invokes paid generation.
  - `canvas-confirm`: Extracts entities, imports local assets, builds/wires/audits canvas nodes at `$0`, then pauses for explicit user confirmation before invoking `opentv_run_node` or `opentv_run_workflow`.
  - `full-pipeline-confirm`: Plans and wires the full production DAG + USD budget estimate, pauses for confirmation, then runs generation and FFmpeg stitching (`opentv_stitch_video`).
- **Visual Cover (`coverImage` & `coverUrl`)**: Optional 16:9 raster cover image (`assets/cover.webp` / `cover.png` / `cover.jpg`), recorded inside `files[]` with SHA-256 and `objects/<sha256>` so both local repository and hosted R2 modes serve verified covers via `GET /api/skills/:id/asset?path=...` (SVG blocked from inline serving to prevent XSS).
- **Integrity (`files[]`)**: Every file inside `skills/<id>/` is recorded with relative `path`, `bytes`, `sha256`, `mediaType`, and content-addressed `objectKey` (`objects/<sha256>`).

## 3. Contributor Workflow

1. Create `skills/<skill-id>/SKILL.md` (with YAML frontmatter `name` matching `<skill-id>` and `description`), a 16:9 cover image at `skills/<skill-id>/assets/cover.webp` (recommended `960×540` WebP), and optional `references/*.md` files.
2. Add the metadata entry in [`skills/catalog.json`](../skills/catalog.json), binding only real MCP tool names from `server/mcp/tools.ts` and curated model IDs from `shared/model-presets.ts`.
3. Bump the skill's `version` for metadata-only edits, including title or description changes. `skills:sync` advances `generatedAt` when the catalog hash changes and preserves it on repeat runs. Synchronize hashes and validate with these commands.
   ```bash
   npm run skills:sync
   npm run skills:check
   ```
4. Run unit and integration tests:
   ```bash
   node --experimental-strip-types --test tests/skill-marketplace.test.ts tests/desktop-skill-catalog.test.ts
   ```

## 4. Publishing Hosted Snapshots to Cloudflare R2

The [Publish skill catalog workflow](../.github/workflows/publish-skill-catalog.yml) runs only on manual dispatch from `main`. It updates the [hosted main catalog](https://releases.open-design.ai/open-tv/skills/main/catalog.json). Desktop builds do not publish the catalog. When skills change, preview and publish the updated catalog separately after approval so existing installs receive the changes. App-only releases need no catalog publication.

### Preview and approve

1. Check the catalog locally. The validator checks every `mcpTools` entry against the server registry, curated models, package files, MIME types and hashes. The publisher builds the manifest in memory and lists every key and SHA-256 in `objectSha256`. The digest `objectListSha256` covers that map as compact UTF-8 JSON in publication order, without a trailing newline.

   ```bash
   npm run skills:check
   npm run skills:publish:r2 -- --dry-run
   ```

2. After merge, run the default preview on GitHub. The preview needs no R2 credentials and makes no R2 requests.

   ```bash
   gh workflow run publish-skill-catalog.yml --ref main -f dry_run=true
   ```

3. Review the catalog version, skill count and object hashes in the run summary. Record both the full `approved_sha` and the object list SHA-256 in the approval request. Obtain explicit owner approval and any required company approvals. If `main` changes, preview and approve the new commit before publishing.

### Publish and verify

Only after approval, use the exact 40-character lowercase SHA from that preview. Before checkout or credential selection, the workflow rejects a missing or malformed `approved_sha` or one that differs from the dispatch commit. The SHA check binds the run to the supplied commit. The operator remains responsible for obtaining approval.

```bash
gh workflow run publish-skill-catalog.yml --ref main -f dry_run=false \
  -f approved_sha='<full SHA from the approved preview>'
```

Live publication requires approval in the main-only `skills-production-release` environment. Configure both `CLOUDFLARE_R2_SKILLS_AK` and `CLOUDFLARE_R2_SKILLS_SK` there and remove repository or organization copies. Either missing secret stops publication. Verify the credentials can write only under `open-tv/skills/`. If your storage policy grants access to the entire shared bucket, keep live publication disabled until the storage administrator provides an isolated write path. Never reuse desktop release keys.

The destination uses repository variables `CLOUDFLARE_R2_RELEASES_URL` (R2 S3 endpoint), `CLOUDFLARE_R2_RELEASES_BUCKET` (must equal `open-design-releases`) and `CLOUDFLARE_R2_RELEASES_PUBLIC_ORIGIN` (must equal `https://releases.open-design.ai`).

The [publisher](../scripts/publish-skills-r2.ts) checks remote `main` before uploading and again before updating the pointer. It writes in this order and requires HTTP 200, the expected MIME type and a matching SHA-256 on each public readback.

1. `open-tv/skills/objects/<sha256>` stores each distinct file once.
2. `open-tv/skills/snapshots/<full-commit-sha>/catalog.json` stores the immutable manifest. Existing files and snapshots are reused only after verification.
3. `open-tv/skills/main/catalog.json` serves the same manifest with cache revalidation. Compare the commit and object list SHA-256 in the successful run summary with the approved preview.

### Roll back

If the final readback fails, the pointer may already have changed. Check the public catalog and its `sourceCommit` before retrying. To restore a known-good version, submit a PR restoring the complete `skills/` tree from the last good commit, including `catalog.json`. Give the restored catalog a fresh `generatedAt` so the rollback can supersede the bundled revision. After it merges, preview, approve and publish the new `main` head as above. The restored files retain their hashes. The new `sourceCommit` changes the manifest hash. Keep existing snapshots and blobs for cached clients. The publisher rejects reruns of stale commits.

## 5. Runtime Integration Points

- **REST API** (mounted under both standalone `/api` and hosted `/api/opentv` prefixes): `GET /skills`, `POST /skills/sync`, `GET /skills/:id`, `GET /skills/:id/files?path=...`, `GET /skills/:id/asset?path=...`, `PATCH /skills/:id`, `POST /skills/:id/install`, `POST /skills/install`, `POST /skills/import`, `DELETE /skills/:id`. Local filesystem mutations (`sync`, `import`, `install`, `patch`, `delete`) require loopback origin/host and are rejected in hosted multi-tenant mode.
- **Dynamic MCP Resources**: Every enabled official, hosted, or locally imported custom skill is automatically exposed at `opentv://skills/<resourceSlug>` over both Streamable HTTP `/mcp` and Stdio `mcp/index.ts`.
- **Studio Slash Mounting**: Typing `/` in either the Home Composer or Canvas `AgentPanel` filters enabled skills, mounts one or more removable skill chips, and injects their `SKILL.md` playbooks into Native and CLI Agent runs.
