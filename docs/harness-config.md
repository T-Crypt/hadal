# Harness config

HADAL keeps one canonical harness definition in `<data folder>/harness.yaml`: roles, skills, MCP servers, permissions, and policies. HADAL owns the schema, the validator, and the renderers. Homelab exports its current roles, skills, and MCP servers into this file and reads it back through `hadal harness`; other harnesses become clients of one definition instead of each having its own renderer.

The file is optional. An install without it behaves as before: `mcp-servers.json`, `lsp-servers.json`, `profiles/*.json`, and `agents/*.md` keep working unchanged.

## Schema

`schema_version` is `1`. Unknown fields, wrong types, unknown skill references, and inline secrets are errors. Missing optional values get safe defaults.

```yaml
schema_version: 1
metadata:
    name: "Homelab staff"
    description: "Roles, skills and MCP servers shared by the lab harnesses"
    source: "homelab"
    revision: "7126156b"
    updated: "2026-12-23"
    generator: "scripts/agents/harness_bridge.py"

defaults:
    model: "agent"
    provider: "llama-swap"
    thinking: "medium"

policies:
    permissions:
        edit: "deny"
        shell:
            allow: ["*"]
            deny: ["*git push*"]
        external_directory: "deny"
    harnesses:
        claude:
            edit: "allow"

roles:
    router:
        description: "Front door: classifies, routes and briefs stages."
        body: |
            You are the router. ...
        model: "agent"
        provider: "llama-swap"
        thinking: "high"
        tools:
            omp: ["read", "glob", "grep", "bash", "task"]
            claude: ["Read", "Grep", "Glob"]
            pi: ["read", "bash"]
        skills: ["code-review", "repo-work"]
        autoload: ["unslop"]
        spawns: ["plan", "coder"]
        only: ["omp", "pi"]
        disabled_in: []
        permissions:
            edit: "deny"

skills:
    code-review:
        source: "{repo}/harnesses/agents/skills/code-review"
        trust: "trusted"
        scope: "global"
        description: "Review a change against its spec."
        disabled_in: []
    unslop:
        source: "~/.agents/skills/unslop"
        trust: "project"
        scope: "role"

mcp_servers:
    ome:
        command:
            linux: "{repo}/harnesses/agents/ome-mcp-full"
            windows: "C:/Program Files/nodejs/node.exe"
        args:
            linux: ["{harness}"]
            windows:
                [
                    "C:/Users/Trevin/AppData/Roaming/npm/node_modules/oh-my-epiq/dist/mcp.js",
                    "{harness}",
                ]
        timeout: 60
        platforms: ["linux", "windows"]
        description: "Issue board: pick up, move, comment and close tickets."
    lab:
        command: "{python}"
        args: ["{repo}/scripts/lab/lab_mcp.py"]
        project: "homelab"
    remote:
        url: "https://example.test/mcp"
        headers:
            Authorization: { env: "HADAL_REMOTE_TOKEN" }
        env:
            TOKEN: { env: "HADAL_REMOTE_TOKEN" }
        disabled_in: ["claude"]

retired_servers:
    epiq: "Renamed to ome."
```

### Top level

| Field             | Meaning                                                                                                          |
| ----------------- | ---------------------------------------------------------------------------------------------------------------- |
| `schema_version`  | Required. Must be `1`. A future schema version is a new number; older HADAL refuses it with a clear error        |
| `metadata`        | Optional provenance: `name`, `description`, `source`, `revision`, `updated`, `generator` (strings)               |
| `defaults`        | Optional safe defaults for roles: `model`, `provider`, `thinking`                                                |
| `policies`        | Optional permissions: `permissions` (default) and `harnesses` (by harness name). See [Permissions](#permissions) |
| `roles`           | Mapping of role name to role. All fields except `description` have defaults                                      |
| `skills`          | Mapping of skill name to skill. Every skill named by a role must exist here                                      |
| `mcp_servers`     | Mapping of server name to MCP server entry                                                                       |
| `retired_servers` | Optional mapping of retired server names to reasons. Exporters and bridges use it to strip old entries           |

### Roles

| Field         | Default                         | Meaning                                                                                                |
| ------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `description` | required                        | One line shown in agent listings and router prompts                                                    |
| `body`        | `""`                            | The role's instructions. Inline text, usually a `\|` or `>` block scalar                               |
| `model`       | `defaults.model`                | Model id, or `provider/model`                                                                          |
| `provider`    | `defaults.provider`             | Provider id added when `model` has no `/`                                                              |
| `thinking`    | `defaults.thinking` or `medium` | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`                                              |
| `tools`       | `{}`                            | A list of tool names for every target, or a mapping by harness (`default`, `omp`, `claude`, `pi`, ...) |
| `permissions` | none                            | Overrides policies for this role. See [Permissions](#permissions)                                      |
| `skills`      | `[]`                            | Skill names the role may open on demand                                                                |
| `autoload`    | `[]`                            | Skill names placed in the role's prompt at spawn                                                       |
| `spawns`      | `[]`                            | Role names this role may spawn (OMP front matter)                                                      |
| `only`        | absent                          | If set, the role renders only for these harness names                                                  |
| `disabled_in` | `[]`                            | Harness names the role is omitted for                                                                  |

### Skills

| Field         | Default   | Meaning                                                                                            |
| ------------- | --------- | -------------------------------------------------------------------------------------------------- |
| `source`      | required  | Skill folder or `SKILL.md` path. `~` is expanded; `{repo}`, `{python}`, `{harness}` fill at export |
| `trust`       | `trusted` | `trusted`, `project`, or `untrusted`                                                               |
| `scope`       | `global`  | `global`, `project`, or `role`                                                                     |
| `description` | absent    | Optional short description                                                                         |
| `disabled_in` | `[]`      | Harness names the skill is omitted for                                                             |

### MCP servers

| Field         | Default            | Meaning                                                                                                                               |
| ------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `command`     | one of command/url | Executable path or name, or a mapping by platform (`linux`, `windows`, `darwin`; `macos` is an alias for `darwin`)                    |
| `args`        | `[]`               | Argument list, or a mapping by platform                                                                                               |
| `url`         | one of command/url | Streamable HTTP address (`http://` or `https://`); cannot be combined with `command` or `args`                                        |
| `env`         | absent             | Environment variables passed to the server, as references only                                                                        |
| `headers`     | absent             | HTTP headers, as references only                                                                                                      |
| `cwd`         | absent             | Working folder for a stdio server                                                                                                     |
| `timeout`     | absent             | Request and connect timeout in seconds, `0` to `86400`; `0` means no timeout                                                          |
| `platforms`   | absent             | Limits the server to these platforms                                                                                                  |
| `requires`    | absent             | Path that must exist on this host or the server is skipped; `~` is expanded                                                           |
| `project`     | absent             | Project-scoped server. A global export includes only entries without `project`; a project export includes only matching entries       |
| `disabled`    | `false`            | Leave the entry out everywhere                                                                                                        |
| `disabled_in` | `[]`               | Keep the entry in these harnesses' files with `enabled: false` (OpenCode and Codex use `enabled: false` too) instead of connecting it |
| `description` | absent             | Short description                                                                                                                     |

Token substitution fills `{python}`, `{repo}`, and `{harness}` in `command`, `args`, `url`, `cwd`, and `requires`. `hadal harness export` defaults `{repo}` to `--repo`, else `HADAL_HARNESS_REPO`, else the current folder; `{python}` to `--python`, else `HADAL_HARNESS_PYTHON`, else `python3`. HADAL's own runtime uses `HADAL_HARNESS_REPO` and `HADAL_HARNESS_PYTHON` the same way.

#### Env references only

`env` and `headers` values must reference an environment variable. Inline values are a validation error.

```yaml
env:
    TOKEN: { env: "MY_TOKEN" }
    OTHER: "${MY_OTHER_TOKEN}"
```

`hadal harness show`, `validate`, and `export` previews never print resolved values. An export preview shows `${MY_TOKEN}`. `hadal harness export --out FILE` resolves references for the target harness and writes the file with mode `0600`; the command's stdout still prints only the path. A server whose referenced variable is unset is skipped with a warning that names the variable, not a value.

### Permissions

```yaml
permissions:
    edit: "allow" # allow | deny
    shell:
        allow: ["*"]
        deny: ["*git push*", "*rm -rf*"]
    external_directory: "deny" # allow | deny
```

Precedence, lowest first: `policies.permissions`, `policies.harnesses[<harness>]`, the role's `permissions`. For shell rules, `allow` follows the same order and `deny` lists merge with duplicates removed. The OpenCode role renderer emits these as ordered `permissions` rules (`shell` allows, `shell` denies, `external_directory`, `edit`); the other role renderers ignore permissions.

## CLI

`hadal harness` runs without starting a server.

```bash
# Write a starter file in the data folder (default: $HADAL_DIR, else ~/.hadal)
hadal harness init
hadal harness init --file /tmp/harness.yaml --force

# Strict validation. Exit 0 valid, 2 invalid, 1 missing file.
hadal harness validate --file /tmp/harness.yaml --json

# Normalized config as JSON. Env references stay references.
hadal harness show --json

# Convert a legacy mcp-servers.json (servers/retired or mcpServers) to canonical YAML.
# With --from FILE, the canonical file supplies roles and skills as the base.
hadal harness import --mcp-legacy ~/homelab/harnesses/agents/mcp-servers.json --out /tmp/harness.yaml
hadal harness import --from /tmp/harness.json --data /tmp/data --force

# Render MCP configs (targets: hadal, pi, omp, claude, opencode, codex, empryo)
hadal harness export --target pi --repo ~/homelab --python /usr/bin/python3 --json
hadal harness export --target pi --out /tmp/pi-mcp.json
hadal harness export --target opencode --project homelab --out /tmp/opencode.json

# Render role Markdown (omp, claude, pi, hadal, opencode); several roles need --out DIR or --json
hadal harness export --target omp-roles --role router
hadal harness export --target omp-roles --out /tmp/omp-agents --skills-dir ~/.agents/skills
hadal harness export --target opencode-roles --out /tmp/opencode-agents

# Skills manifest JSON, and normalized YAML
hadal harness export --target skills --repo ~/homelab --json
hadal harness export --target yaml --out /tmp/harness.yaml
```

Options: `--data DIR`, `--file PATH`, `--json`, `--out PATH`, `--force`, `--dry-run`, `--target TARGET`, `--role NAME`, `--repo DIR`, `--python PATH`, `--harness NAME`, `--project NAME`, `--platform linux|windows|darwin`, and `--skills-dir DIR`.

Without `--out`, export prints masked preview content (env placeholders, never values) or a JSON envelope with `{ok, target, files: [{name, content}], warnings}`. With `--out`, a single-file target writes that file; a role target with several roles treats `--out` as a folder and writes `<role>.md` files. `--json` with `--out` writes the files and returns masked content plus the written paths. `--dry-run` prints the destination and writes nothing. `--json` output never contains an env value.

Role renderers:

- `omp-roles`: YAML front matter (`name`, `description`, `tools` plus `yield`, `model: [provider/model]`, `thinkingLevel`, `spawns`, `autoloadSkills`) and the body plus a skills note.
- `claude-roles`: front matter (`name`, `description`, `model`, `tools` as a comma list), body, and skills note with autoload skills first.
- `pi-roles` and `hadal-roles`: simple front matter (`description`, `model`, `thinking`, `tools`), body, inlined autoload skills read from `--skills-dir`, and skills note. They match the `agents/<name>.md` format HADAL reads; write them with `--out <data folder>/agents` to install them.
- `opencode-roles`: front matter (`description`, `mode: primary`, `permissions` from the merge above), body, and skills note.

The skills note points at `--skills-dir/<name>/SKILL.md` when `--skills-dir` is given, else at the skill's `source` with `{repo}` filled. Harness names in `only`, `disabled_in`, and `tools` are arbitrary identifiers; the built-in export targets are `hadal`, `pi`, `omp`, `claude`, `codex`, `opencode`, and `empryo`.

## HADAL runtime integration

The built-in `mcp` extension reads `harness.yaml` as an optional source, merges it with the legacy config, and watches both files:

- Legacy text is `mcp-servers.json` when that file is present and non-empty, else the module's `servers` setting, as before.
- `harness.yaml` entries use the global set (no `project`), the host platform, `requires`, `disabled`, and `disabled_in: hadal` filters, resolve `{python}`/`{repo}`/`{harness}`, and resolve env references from HADAL's environment in memory.
- Precedence: `harness.yaml` is the base; `mcp-servers.json` (or the setting) overrides the same server name. An install with only `mcp-servers.json` behaves exactly as before. An install with only `harness.yaml` uses it.
- A broken `harness.yaml` produces `MCP config: ...` notices and contributes no servers; the legacy config keeps working. An edit to either file reloads on the next change event (150 ms debounce); the loader also checks the file's stat signature on next use.
- `lsp-servers.json`, `lsp`, `profiles/*.json`, and `agents/*.md` are unchanged. Role definitions can be exported as HADAL agent files with `hadal harness export --target hadal-roles --out <data folder>/agents`.

## Ownership and migration

- **HADAL** defines the schema (`src/server/harness/schema.ts`), the strict YAML subset (`yaml.ts`), validation and safe defaults, the loaders (`store.ts`, `legacy.ts`), the renderers (`render.ts`), the runtime MCP merge (`mcp.ts`), and the `hadal harness` CLI (`src/cli/harness.ts`). HADAL does not rename stored document kinds or extension ids.
- **Homelab** owns the bridge and its apply scripts (`scripts/agents/harness_bridge.py`, `apply_agent_tools.py`, `apply_roles.py`). The bridge exports homelab's current sources into canonical YAML and prefers the HADAL CLI when `~/.hadal/harness.yaml` exists, with a fallback to the current files. See homelab's `guide/harnesses.md` for its dated entry.
- **The live file** is `<data folder>/harness.yaml`, edited by the owner or generated by a bridge. Nothing writes `~/.hadal/harness.yaml` as a side effect of validation, export previews, or tests.

Migration path:

1. Run `hadal harness validate` on any candidate file; fix errors before installing.
2. Convert existing MCP definitions with `hadal harness import --mcp-legacy <file> --out <data>/harness.yaml`.
3. Move roles and skills into the file, or let homelab's bridge generate it with provenance in `metadata`.
4. Keep `mcp-servers.json` during the transition; it still wins on a name conflict, so rollback is removing `harness.yaml`.
5. Point homelab's apply scripts at the HADAL CLI. Their fallback reads the old repo files when the file or CLI is absent.

## Extension points

- **New render target:** add a branch in `renderMcpTarget` or `renderRoles` (`src/server/harness/render.ts`), a CLI target alias if needed, snapshot tests, and a sidebar row if a new doc page is needed. Do not change stored HADAL document kinds for it.
- **New schema field:** keep it optional with a default, validate it strictly in `schema.ts`, round-trip it in `formatHarnessYaml`, and bump `schema_version` only for an incompatible change. Older HADAL refuses a newer `schema_version` with a clear error.
- **New policy:** extend `Permissions` and the merge order; only the renderers that need it read it. A policy is data, so it can change without a restart.
- **Self-improvement:** a harness can propose a new role, skill entry, or policy as a diff to `harness.yaml`; the owner approves and writes it. Validation errors name the dotted path, and export previews never expose env values, so a proposal can be reviewed before it runs.
- **Watcher:** `watchHarnessConfig` in `store.ts` is the shared watcher (`fs.watch` with a debounce); `HarnessConfigStore` rereads on next use if an event is missed.

## Remaining renderers

This first version covers MCP configs (HADAL, Pi, OMP, Claude Code, OpenCode, Codex, Empryo), role Markdown (OMP, Claude Code, Pi/HADAL, OpenCode), the skills manifest, and legacy MCP import. Still owned by homelab's apply scripts or not yet rendered from `harness.yaml`: router prompt templates and pipeline profile substitutions (`ROUTER-*.md`), launchers (`hq`, `hq-fast`, `router-*`), model provider files (`models.json`, `models.yml`, OpenCode/Empryo providers), the global `AGENTS.md` copies, `pstack-models.md`, the git guard and hygiene timer, and Pi's `mcp-tools.json` / `hq/skills.json` slices. They keep using homelab's current files until their renderers are added.

## Tests

`test/harness-config.test.ts` covers the strict YAML subset and its errors, schema validation and safe defaults, round trip, store reloads, the watcher, every MCP target's rendered shape, platform/project/requires/disabled_in/substitution/env filters and secret-free previews, role and OpenCode permission rendering, skills manifest, and legacy import. `test/harness-cli.test.ts` covers `init`, `validate`, `show`, `import`, and `export` output, JSON shapes, file modes, and secret-free output. `test/harness-mcp.test.ts` covers the runtime merge, reload, precedence, env resolution, and fallback when `harness.yaml` is invalid.
