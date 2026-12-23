# Releases

HADAL ships a stable release every other Friday. Beta releases come out as they are ready during the two-week cycle,
and patch releases come out when a fix cannot wait for the next stable Friday.

## The cycle

A release cycle is two weeks: the Friday after a stable release opens the next release branch, the second Thursday is
the code freeze, and the second Friday publishes the stable release.

| When                           | What happens                                                                                                                                                                                                                                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Friday, after a stable release | The branch of the next stable release opens: `release/X.Y.0`, from `main`. The first week is open for the changes that make the release.                                                                                                                                                                                         |
| Saturday to second Thursday    | Ready pull requests merge into the release branch. A beta comes out when something worth trying lands.                                                                                                                                                                                                                           |
| Second Thursday, end of day    | Code freeze: from now on, only fixes go into the release branch. The last beta comes out.                                                                                                                                                                                                                                        |
| Second Friday                  | The review and live-test rounds run on the release branch, and their fixes go in. Then the release pull request merges into `main`, and the annotated tag `vX.Y.0` and the GitHub release publish it. `.github/workflows/publish.yml` puts it on npm as `@tcrypt/hadal`. The release workflow also archives that version's docs. |

A cycle with nothing ready to ship has no stable release; work that is not ready by the freeze waits for the next
cycle. A beta can still ship from the open release branch between stable releases when a change is ready to try.
HADAL is before 1.0, so a minor release can change behavior, and its notes say so.

## Tags, signing, and npm provenance

A release is an annotated tag and a GitHub release. The tag names the version in `package.json` and is never moved.

- **Annotated tags are required.** Create the tag on the release commit with `git tag -a vX.Y.Z -m "HADAL vX.Y.Z"`.
  `git cat-file -t vX.Y.Z` must print `tag`; a lightweight tag is not a release tag.
- **Sign the tag when a maintainer has a key.** HADAL stores no signing key and does not require one, but a maintainer
  with a configured GPG or SSH signing key signs the annotated tag: `git tag -s vX.Y.Z -m "HADAL vX.Y.Z"` (or
  `git tag -s -a` to state it explicitly). Check it with `git tag -v vX.Y.Z`; only report a tag as signed when that
  check passes. `git push origin vX.Y.Z` pushes the tag. The signing key stays in the maintainer's own Git
  configuration, never in the repository.
- **Publishing uses npm trusted publishing.** `.github/workflows/publish.yml` authenticates to npm with GitHub
  Actions OIDC, so no npm token is stored. Publishing `--provenance` produces an npm provenance attestation naming
  this repository, commit, and workflow; keep `id-token: write` on the workflow, run it on GitHub-hosted
  `ubuntu-latest`, and use npm 11.5.1 or newer (Node 24 brings npm 11.x). The version page on npm shows the
  attestation; `npm audit signatures` checks the attestations of installed packages. A pre-release version is
  published under npm's `beta` dist-tag, never `latest`.
- **Each release also gets an SBOM.** After `npm publish` succeeds, the workflow generates a CycloneDX SBOM from the
  lock file for the production dependencies (`npm sbom --package-lock-only --omit=dev --sbom-format=cyclonedx
--sbom-type=application`) and attaches it to the GitHub release as `hadal-vX.Y.Z.cdx.json`. Attaching the asset
  uses `contents: write`; trusted publishing uses `id-token: write`.

The first release was `v0.29.0`, 2026-11-17, a GitHub release only. `v0.30.0` is the first release on npm; its first
publish was by hand as described under [Trusted publishing](#trusted-publishing).

## Versions

- **A stable release is a minor version**: 0.31.0, then 0.32.0, every other Friday. Because HADAL is before 1.0, a
  minor release can also change behavior, and the notes say so.
- **A beta is the next release with a number**: `0.31.0-beta.1`, `0.31.0-beta.2`. Its commit is "Version
  0.31.0-beta.N", and only `package.json` and `package-lock.json` change in it.
- **A fix that cannot wait for the next stable Friday is a patch release** (0.31.1), from the last stable tag, on
  any day. It goes into the open release branch too.

## Pull requests

- Open pull requests against `hadal`. A maintainer merges a ready one into the open release branch, with a merge
  commit that names the pull request and its author: `Merge PR #186: … (@Haichiu)`. Your commits keep your name.
- A maintainer's follow-up commits on a pull request name it too: "Follow-up to PR #186 by @Haichiu".
- GitHub marks the pull request merged when the release branch merges into `hadal`.
- A ready pull request in the release branch comes out in the next beta and in the next stable release, every
  other Friday.

## Documentation versions

The docs site at `https://t-crypt.github.io/hadal/docs/` always describes the current `main` version. Each stable
release also keeps its own rendered docs at `https://t-crypt.github.io/hadal/docs/vX.Y.Z/`, and the footer version
picker lists the current docs and every archived release, marking which one is current.

- A stable release's `published` event runs `.github/workflows/docs-archive.yml`. It checks out the release tag,
  builds `docs-site` with `DOCS_BASE=/hadal/docs/vX.Y.Z` and `DOCS_VERSION=X.Y.Z`, and pushes the built files to
  the `docs-archive` branch under `vX.Y.Z/`. It then dispatches the Pages workflow, so the new archive is published
  with the current docs.
- `.github/workflows/pages.yml` checks out `docs-archive` when the branch exists, copies each `vX.Y.Z/` folder
  beside the current docs build, and writes `/hadal/docs/versions.json` (current version plus archived versions,
  newest first). Before the first archive exists, the branch is absent and the build publishes current docs alone.
- The footer text names the version the page describes. Its version picker points to `/hadal/docs/` for current and
  `/hadal/docs/vX.Y.Z/` for an archived release, reading `versions.json` when the page is open so older archived
  builds list releases published after them.
- Archived docs start with the first stable release that includes the versioned docs workflow. A `workflow_dispatch`
  run of Docs Archive can retry a tag, but older tags whose `docs-site` predates `DOCS_BASE` cannot be archived.

`docs-site/README.md` has the local commands for checking a build and previewing an archived base.

## Trusted publishing

`.github/workflows/publish.yml` publishes with [npm trusted publishing](https://docs.npmjs.com/trusted-publishers):
GitHub Actions proves its identity to npm with OIDC, and no token is stored in the repository. Two things must hold:

- The package has a trusted publisher for `T-Crypt/hadal` and the workflow `publish.yml`, with **Allow npm publish**.
- The workflow keeps `id-token: write`, runs on GitHub-hosted `ubuntu-latest`, and uses npm 11.5.1 or newer (Node 24
  brings 11.x). The workflow passes `--provenance` explicitly, and trusted publishing attaches the provenance
  attestation to the published version.

The first version of a package is the exception: npm configures trust on a package that exists, so publish it by hand
once. Run `npm login`, then `npm publish --access public --provenance` from the tag; npm asks for the account's
two-factor code. Then add the trusted publisher with 2FA (npm 11.15 or newer for `npm trust`, or use the website):

```sh
npm trust github @tcrypt/hadal --file publish.yml --repo T-Crypt/hadal --allow-publish
```

or use the package's **Settings → Trusted publishing** on npmjs.com. A new trusted publisher must complete its first
successful publish within two days, or it expires; add it when the next release is ready, not weeks early. After that,
the GitHub release publishes by itself. The `NPM_TOKEN` secret is no longer needed and can be removed.

## Cut a release

Run this checklist for a beta, and again for the stable release. A step that is not done is not skipped: it is written down in the release pull request.

- [ ] **Back up the database.** A SQLite schema migration is one way. Before a migration, HADAL writes a checked backup to `<data folder>/backups/hadal-v<from schema>-<UTC timestamp>.sqlite` and refuses to start if the backup fails. Before a release, also run `node scripts/backup-db [DATA_DIR]` (or `npm run backup-db -- DATA_DIR`) with the server stopped, or copy the whole data folder. HADAL never overwrites or removes old backups.
- [ ] **Check the version.** `package.json` and the release notes name the same version, and `git tag -l vX.Y.0` (or `vX.Y.0-beta.N`) prints nothing: a tag is never moved.
- [ ] **Run the checks.** `npm run format`, `npm run check`, `npm run lint`, `npm run format:check`, and `npm test` all pass on the release branch. If the docs changed, `cd docs-site && npm run check` passes too; the conformance fixture tests run with `node --test test/conformance.test.ts` (CI also runs them in their own job).
- [ ] **Smoke test the CLI and the server.** `node bin/hadal.js cli --help` and `node bin/hadal.js run -p "say hello"` work, the server starts, and a session answers in the browser. The version in Menu → About is the one being released. If a served model is part of the release, run the tool-call conformance suite on it with the command in [conformance.md](conformance.md).
- [ ] **Publish the beta.** Create an annotated tag `vX.Y.0-beta.N` on the release branch (`git tag -a`, or `git tag -s` with a configured key) and make it a GitHub pre-release. Check `git tag -v vX.Y.0-beta.N` when you signed it. It goes to npm's `beta` dist-tag, never `latest`.
- [ ] **Check the trusted publisher.** The package's trusted publisher names `T-Crypt/hadal` and `publish.yml`, and allows `npm publish`. A new configuration must publish within two days, or it expires.
- [ ] **Update CHANGELOG.md.** Add the stable release's entry at the top from the release notes, following [the rules in CHANGELOG.md](../CHANGELOG.md#updating-this-file).
- [ ] **Publish the stable release.** Merge the release pull request into `main`, create the annotated tag `vX.Y.Z` (signed with `git tag -s` when a maintainer key is configured; verify with `git tag -v`), and make the GitHub release. `publish.yml` puts it on npm's `latest` tag with provenance and attaches `hadal-vX.Y.Z.cdx.json`; Docs Archive publishes `/hadal/docs/vX.Y.Z/`.
- [ ] **Check the release notes.** A one-way or risky step has its `[!WARNING]` alert at the top, and a needed step has `[!IMPORTANT]`. The app reads the warning: it asks the owner to confirm that release and never installs it by itself, so the alert is the only place a person learns what to do first.
- [ ] **Check the published release.** The npm version is on the right dist-tag, its provenance attestation names `T-Crypt/hadal` and `publish.yml`, the GitHub release has the SBOM asset, and the archived docs open at `https://t-crypt.github.io/hadal/docs/vX.Y.Z/` with the version picker listing it.

## Publishing a beta

1. On the release branch, set the version: `npm version 0.31.0-beta.1 --no-git-tag-version`, then commit "Version
   0.31.0-beta.1".
2. Run `npm run check`, `npm run lint`, and `npm test`.
3. Create an annotated tag `v0.31.0-beta.1` (`git tag -a`, or `git tag -s` with a configured key), verify it with
   `git tag -v` when signed, and push the branch and the tag.
4. Make a GitHub release from the tag and mark it as a pre-release. Its notes are short: what is new since the last
   beta, with credits, written as [release-notes.md](release-notes.md) says.
5. A version with a pre-release part (`-beta.N`) is marked as a pre-release on GitHub, so people who do not choose
   betas never get it. Docs Archive skips pre-releases.

A pre-release on GitHub is not the repository's latest release, and the version tag of a beta is not a release tag for updates. So people who do not choose betas never get one.

## Running betas

- **From the app**: turn on **Beta updates** in Menu → Extensions → Installed → HADAL updates (since 0.27.0). Menu → Update HADAL then offers betas too, marked **Beta**. Turn it off to wait for the next stable release: the app never offers an older version. With **Install new versions by themselves** on too, betas install by themselves.
- **A global npm install**: `npm install -g @tcrypt/hadal@beta`. Go back with `npm install -g @tcrypt/hadal@latest`.
- **A git checkout**: `git checkout v0.31.0-beta.1`, then `npm install`.

A beta is tested less than a release. Run `node scripts/backup-db` (or copy `~/.hadal`) before you run one: a beta can change stored data one way, and then the version before it cannot read the data.
