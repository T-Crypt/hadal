# HADAL docs site

The site at https://github.com/T-Crypt/hadal. It renders the repository's `docs/**/*.md`, `SECURITY.md`, and `CONTRIBUTING.md` where they are, with [Starlight](https://starlight.astro.build): there is no copy of any page here. Pi reads the same files, so they stay plain Markdown, without front matter.

This folder has its own dependencies. Install them here, never at the repository's root:

```sh
cd docs-site
npm ci
npm run dev -- --host 127.0.0.1 --port 4321   # http://127.0.0.1:4321/hadal/docs/
npm run build                                 # into dist/
npm run check                                 # as CI builds it, with every check
```

## How it works

- `src/repo-docs.mjs` loads the pages. A page's title is its `# H1`, and its address is its path: `docs/extensions/tools.md` is `/hadal/docs/extensions/tools/`, `docs/index.md` is `/start/`. A relative link to a page goes to that page on the site; a link to anything else (code, an example) goes to GitHub, at the commit the site was built from.
- Each build checks every relative link and anchor of every page, as GitHub makes anchors, and fails with the list of problems. It also checks that the reference pages and `types/hadal.d.ts` give each member the same Since line, that the tutorial's code is the tested example, and that `docs/` has no symbolic links (`src/reference-check.mjs`, `src/repo-docs.mjs`).
- `src/sidebar.mjs` is the sidebar. A new page must be added there, or the build fails.
- A reference member's line `Since 0.14.0 · Stable` shows as two tags.
- `src/pages/index.astro` is the home page, the one page that is not in `docs/`.
- The build puts a copy of `types/hadal.d.ts` at `/hadal/docs/hadal.d.ts`, and the `types/pocket.d.ts` shim at `/hadal/docs/pocket.d.ts`.

## Versions

`/hadal/docs/` is always the current `main` docs. Every stable release also keeps its own build at `/hadal/docs/vX.Y.Z/`, and the footer version picker lists the current docs and the archived releases, marked.

Two environment variables make a build for another release:

- `DOCS_BASE` sets the path prefix used by every page, link, and asset. It defaults to `/hadal/docs`; an archive uses `/hadal/docs/vX.Y.Z`.
- `DOCS_VERSION` sets the version the footer names. It defaults to the version in `package.json` (the release tag's version when built from a release).

`scripts/versions.mjs` writes `versions.json` (the current version and every `vX.Y.Z/` folder beside it, newest first) into the output; the build runs it for the current version, and the Pages workflow runs it again after copying archived builds in. The footer reads `/hadal/docs/versions.json` when opened, so an archived build from an older release still lists newer releases; without JavaScript it shows the list the build had. `DOCS_VERSIONS` (comma-separated versions) lets the Pages and Docs Archive workflows include the archived versions in that server-rendered list.

To check an archived-base build locally:

```sh
cd docs-site
npm ci
DOCS_BASE=/hadal/docs/v0.30.0 DOCS_VERSION=0.30.0 npm run build
node scripts/versions.mjs dist
cat dist/versions.json
npm run preview -- --host 127.0.0.1 --port 4321   # http://127.0.0.1:4321/hadal/docs/v0.30.0/
```

## Publishing

`.github/workflows/pages.yml` builds this site and copies `site/` beside it, on each push to `main` that changes them, and deploys both to GitHub Pages. It publishes `main` only; a run by hand (`gh workflow run pages.yml --ref main`) publishes `main` again. `.github/workflows/docs.yml` builds the docs on pull requests. Both install with `npm ci --ignore-scripts`: no package runs code at install.

On each stable GitHub release, `.github/workflows/docs-archive.yml` checks out the release tag, builds the docs with `DOCS_BASE=/hadal/docs/vX.Y.Z`, pushes that output to the `vX.Y.Z/` folder of the `docs-archive` branch, and dispatches Pages. Pages checks out `docs-archive` when it exists (absent before the first archived release), copies every `vX.Y.Z/` folder beside the current build, and writes `/hadal/docs/versions.json`. A pre-release is not archived. `workflow_dispatch` on Docs Archive retries or archives an older stable tag whose `docs-site` already supports `DOCS_BASE` and `versions.json`.

The owner sets, once: Settings → Pages → Source: GitHub Actions, and Settings → Environments → `github-pages` → required reviewers, with its deployment branches kept to `main`. Docs Archive needs the built-in `GITHUB_TOKEN` to push the `docs-archive` branch (permissions `contents: write`) and dispatch Pages (`actions: write`); keep that branch unprotected. Archived pages link to code at the release tag's commit.
