# Model profiles

A profile is the set of behaviour HADAL applies to a served model: thinking defaults for roles, tool-repair policy,
loop-guard repeats, read limits and outline budgets, compaction thresholds, the optional prompt tail, the edit style,
and subagent fork policy. HADAL selects one by the model's local architecture facts and the owner's overrides,
without loading a model or contacting a provider.

The built-in table is [`src/server/profiles/table.json`](../src/server/profiles/table.json). It defines `default`,
`qwen35-dense`, `qwen35-moe`, `qwen4exp` (Qwen3.8-Flash-Next and other `qwen4exp` weights), and `qwen4-dense` (a
placeholder that extends `qwen35-dense` until Qwen4 dense weights ship). Adding an architecture is one row in the
table:

```json
{ "architecture": "myarch", "experts": 0, "profile": "qwen4-dense" }
```

## Detection and facts

HADAL reads only local metadata:

1. **Owner override** in `profiles/*.json`: a `models["provider/modelId"]` entry's `profile` names a profile directly,
   or its `architecture`, `experts`, and `contextWindow` fields override facts before rule matching.
2. **Engine metadata** already cached by HADAL from a llama-swap `/v1/models` answer (if the server reports it):
   `meta.architecture` or `meta.llamaswap.architecture`, `meta.experts` or `meta.llamaswap.experts`, and
   `meta.contextWindow` or `meta.llamaswap.contextWindow`. Reading the cache never asks again and never loads a model.
3. **`models.json` model fields**: a custom provider model entry may carry optional `architecture` (for example
   `qwen35` or `qwen4exp`), `experts` (0 is dense, more is MoE), and `contextWindow` beside its `id`. The Providers
   form never adds `architecture` or `experts`; hand-edit `~/.pi/agent/models.json` (or keep them when the endpoint is
   added by an extension). HADAL's `CustomProviders` keeps these fields when editing an endpoint.
4. **The model runtime's `contextWindow`** when known, and the architecture rules in the table.

Precedence for facts is owner override > `models.json` metadata > llama-swap metadata > (for context) the model
runtime. HADAL does not guess an architecture from a model's name or id. A model with no architecture metadata, an
unknown architecture string, or a Qwen3.5 model with no expert count gets `default`. Architecture rules may also
constrain `experts`, `minExperts`, `maxExperts`, `minContextWindow`, and `maxContextWindow`; the first matching rule
wins. Owner rules come before built-in rules.

## Owner overrides

The data folder's `profiles/` folder holds JSON files, checked for changes on the next use without a restart. Each
file is either a profile document or a table overlay.

A profile document adds or overrides one profile. Without `extends` it extends the profile of the same name when
one exists, otherwise `default`:

```json
{
    "name": "my-qwen",
    "extends": "qwen35-dense",
    "thinking": { "roles": { "plan": "high", "review": "high", "implement": "low" } },
    "loopGuard": { "repeats": 4 },
    "read": { "limit": 400 },
    "compaction": { "reserveFraction": 0.2, "keepRecentTokens": 20000 },
    "promptTail": { "mode": "append-only", "note": "Work in small steps." },
    "editStyle": "anchored"
}
```

A table overlay has any of `profiles`, `rules`, or `models`:

```json
{
    "profiles": {
        "big-context": { "extends": "default", "compaction": { "reserveFraction": 0.1 } }
    },
    "rules": [{ "architecture": "custom", "minContextWindow": 200000, "profile": "big-context" }],
    "models": {
        "faux/faux-1": { "profile": "big-context" },
        "llama-swap/Qwen4": { "architecture": "qwen4", "experts": 0 }
    }
}
```

Precedence is built-in table < owner files (`table.json` first, then other files sorted by name) < owner rules over
built-in rules; an explicit
`models["provider/modelId"].profile` wins over rule matching. Every field is validated strictly: unknown keys, wrong
types, out-of-range numbers, unknown `extends`, unknown profile names, and invalid JSON are refused. A bad file,
profile, rule, or model entry is skipped with a logged `Profiles: ...` warning; the previous value or `default` stays.
The `default` profile's built-in values exactly match HADAL's behaviour before profiles existed.

### Profile fields

| Field                         | Default         | Meaning and wiring                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `thinking.default`            | `null`          | Thinking level for a role that names none; `null` keeps the caller's level.                                                                                                                                                                                                                                                                                                                                                               |
| `thinking.roles`              | `{}`            | Per-role thinking levels (`plan`, `review`, `implement`, `fix`, `ship`, or any agent-definition name). Subagent spawns use a role's level only when the call, router stage, and agent definition all leave thinking out; an explicit `thinking` argument, definition, or stage setting always wins, and the session's level still caps the result.                                                                                        |
| `toolRepair`                  | `"lenient"`     | `lenient` repairs slightly wrong tool-call JSON before validation (the old behaviour). `strict` refuses a call whose arguments the repair would change, before it runs, with a blocked result naming the profile.                                                                                                                                                                                                                         |
| `loopGuard.repeats`           | `3`             | Identical calls allowed in one turn before the next is blocked; 3 blocks the third. Applies to the next tool call; default 3 matches the old guard.                                                                                                                                                                                                                                                                                       |
| `read.limit`                  | `500`           | Lines a `read` without an explicit limit returns. An explicit `limit` always wins.                                                                                                                                                                                                                                                                                                                                                        |
| `read.outlineLineBudget`      | `2000`          | Lines of the unread tail scanned for the structural map (0 omits the map).                                                                                                                                                                                                                                                                                                                                                                |
| `read.outlineByteBudget`      | `1000000`       | Bytes of the unread tail read and decoded for that map (0 omits it).                                                                                                                                                                                                                                                                                                                                                                      |
| `compaction.reserveFraction`  | `null`          | Free context kept as a fraction of the served context window (0.01 to 0.9); `null` uses HADAL's existing `summaryReserve(model)`. A profile sets a threshold that moves with the served window.                                                                                                                                                                                                                                           |
| `compaction.keepRecentTokens` | `null`          | Tokens kept verbatim by compaction; `null` leaves Pi Durable's setting.                                                                                                                                                                                                                                                                                                                                                                   |
| `promptTail.mode`             | `"append-only"` | `append-only` appends `note` after the date in the last prompt section (`today`, or `pip_today` for Lantern); `off` omits it.                                                                                                                                                                                                                                                                                                             |
| `promptTail.note`             | `null`          | Optional text for the profile tail, at most 2,000 characters. Default adds no tail text, so the prompt is unchanged.                                                                                                                                                                                                                                                                                                                      |
| `fork`                        | `"allowed"`     | `allowed`: `fork: true` works as before and omitting it starts fresh. `denied`: `fork: true` is refused. `preferred`: a plain spawn (no `agent`, model, thinking, tools, or skills) starts forked as a copy of the parent; explicit `fork: false` starts fresh. Uses the session model's profile.                                                                                                                                         |
| `editStyle`                   | `null`          | Edit style for the session's model when the anchored-edit module's own `style` setting is not explicitly set: `"exact"` (Pi's exact `read`/`edit`), `"anchored"` (`read` prefixes each line with its line number and 12-character hash, and `edit` takes line/hash/replacement with the JS/TS syntax gate), or `null` to leave the module default exact. An explicit module setting wins; otherwise the profile decides per conversation. |

Explicit session, tool-call, agent-definition, router-stage, and HADAL/Pi settings override profile defaults:
`thinking` arguments, `read` limits, `fork: false`, and `compaction.reserveTokens`, `compaction.keepRecentTokens`, or
`compaction.modelOverrides` in `~/.pi/agent/settings.json` all win. Profile changes apply to the next tool call, read,
compaction check, spawn, or request as appropriate.

For the edit style, the precedence is: an explicit `anchored-edit` module setting in Menu → Extensions (`style`
stored as `exact` or `anchored`) wins for every session; when the module setting is untouched, the conversation
model's profile `editStyle` decides; when both leave it unset (`null`), editing stays exact. The module's
`web.settingSet("style")` distinguishes an explicit owner choice from its default. When an owner table adds an
anchored profile, the `read`/`edit` tools offered for resolution accept both forms, and each call uses the style
the session's profile or the explicit module setting selects; a change applies on the next tool resolution or
request. Turning the `anchored-edit` module off restores Pi's exact tools.

### Thinking, prompt tail, and prefix stability

The role defaults are for subagent/agent-definition and router-stage spawns. HADAL's system prompt already puts the
only self-changing section (the date) last. A profile's tail note is appended after the date inside that last
section, so profile edits never move an earlier prompt byte. A test compares the system sections before and after
changing a profile note: every earlier section stays byte-identical and only the tail after the date changes.

## Inspect a selection

Use the CLI without starting the server, loading a model, or contacting a provider:

```sh
npm run profiles -- --model llama-swap/Qwen4 --context-window 262144
# or: node src/server/profiles/cli.ts --data-dir ~/.hadal --agent-dir ~/.pi/agent --model ...
```

It prints JSON with the selected `profile`, `source` (`override`, `architecture`, or `default`), `reason`, the
`facts` and where each came from, the profile settings, and any `warnings` from the current table load. Built-in
extensions also see the same data through `HadalHost.profileFor(spec)` and
`HadalHost.profileForConversation(conversationId)`, and `HadalApp.profileFor(spec)`.

## Conformance and role thresholds

The profile table shapes a model's harness defaults; it does not decide whether a model is good enough for a role.
That is the [tool-call conformance suite](conformance.md)'s job: 40 scripted tool calls through the endpoint's
normal chat-completions protocol, scored with valid and malformed counts and a JSON report. The suite never loads,
swaps, or warms a model. Run it before giving a model a role or alias:

```sh
node src/conformance/main.ts --base-url http://127.0.0.1:9090/v1 --model <model> \
  --timeout-ms 180000 --min-score <operator threshold> --json > conformance-<model>.json
```

The operator sets the threshold for the role (`--min-score`, 0 to 100), guided by the per-category breakdown: measure
first without `--min-score`, then set the floor the role can tolerate (100 requires all 40). A model gets a role only
above that threshold, and roles change only on the operator's word; see [conformance.md](conformance.md) for flags,
scenarios, and by-hand checks, and the `model-smoke` skill for the run before publishing an alias.

Files: [`src/server/profiles/`](../src/server/profiles/) (`table.json`, `schema.ts`, `store.ts`, `cli.ts`). Tests:
`test/profiles.test.ts`, `test/profiles-wiring.test.ts`, `test/custom-providers.test.ts`, and `test/gpu.test.ts`.
