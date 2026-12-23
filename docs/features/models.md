# HADAL features: Models, context, and providers

Providers, model choice, context, and local inference.

## Tool-call conformance

- `hadal conformance` scores any served OpenAI-compatible model on 40 scripted tool calls (single, parallel, nested
  arguments, strings, unicode, thinking, recovery after a tool error) with valid and malformed call counts and a JSON
  report.
- It never loads or swaps a model. Load or warm the model first, then run it with `--min-score` set for the role.
- See [conformance.md](../conformance.md) for the flags, scenario list, scoring and threshold guidance.

## Model profiles

- A table maps a served model's architecture, expert count, and context window to a profile: thinking defaults per role, tool-repair strictness, loop-guard repeats, read limits and outline budgets, compaction thresholds, a prompt tail note, an edit style, and subagent fork policy.
- The built-in profiles are `default`, `qwen35-dense`, `qwen35-moe`, `qwen4exp`, and `qwen4-dense` (seeded from `qwen35-dense`); an unknown model gets `default`, which keeps HADAL's previous behavior.
- Detection uses local metadata only: owner `profiles/*.json` overrides, `models.json` optional `architecture`/`experts` fields, and llama-swap `/v1/models` metadata when reported. It never loads a model or contacts a provider.
- Add or override profiles, rules, and model facts in `~/.hadal/profiles/*.json`; changes apply on next use without a restart, and invalid files are logged and skipped.
- Explicit session, tool-call, agent-definition, router-stage, and HADAL/Pi settings still win over profile defaults.
- Inspect a selection with `npm run profiles -- --model provider/modelId`; see [profiles.md](../profiles.md).

## A lean prompt

- A new session gets only the tools most conversations use.
- `browser`, `subagent`, `background`, `schedule`, `watch_pr`, `ask_someone`, and the design tools wait, and so do their prompt sections.
- The prompt lists them with a line each, and HADAL loads one with `tool_search` when a task needs it.
- On a model whose provider takes tool changes in the messages (Claude 4.8 and 5, and later), the tool joins the list and stays for the conversation.
- On any other, HADAL calls it from a `codemode` script, so the tool list and the prompt cache never change.
- Long guides, such as the design guide and the page-to-app messages of artifacts, are files that HADAL reads when it needs them.
- Turn the **Tool search** module off in Menu → Extensions to offer every tool every time.
- A test keeps HADAL's own part of a plain session's prompt under 14,000 characters (about 5,000 tokens: schemas and this prose run at about 2.75 characters a token), so it does not grow by accident.

## Any provider or model

- Uses HADAL's own model runtime and sign-ins (`~/.pi/agent/auth.json`): pick a model and thinking level per session from the menu that opens up from the model chip in the message box (arrows and Enter pick, with a search box when there are many models), and sign in to providers (API key or subscription) from an inline card in the Providers sheet.
- Expired sign-ins come first with a warning pill.
- API keys cannot be empty or only spaces.
- A failed sign-in shows a short message, technical details folded away, and **Start again**.
- A provider search with no matches offers **Clear search**.
- HADAL's `enabledModels` setting supplies the **Scoped** list, using HADAL's own pattern matching (including wildcards and thinking-level suffixes).
- When any scoped models are available, **[scoped | all]** beside the **Model** heading switches between that list and every model with a configured sign-in.
- The active choice uses the primary color.
- Tab in the search box (or in the picker, when it has no search box) switches it too, also when the search has no matches.
- From the picker's other controls, Tab moves the focus.
- On a touch screen, each choice takes a tap about 40px across.
- Each opening starts scoped.
- Without a scope, when no pattern matches, or when `/model …` searches for models only outside the scope, it shows all instead.
- Switching the list keeps the search and changes no model or setting.
- The default-model picker has the same switch.
- New sessions start with the owner's default model and thinking level: **Make default** under the thinking levels makes the session's the default, and Menu → **Default model** (or the launcher) picks one without changing a session.
- Without one, a new session starts with a trusted project's model/thinking default, then the last model anyone picked, then HADAL's global default.
- To use project defaults, Menu → **Default model** → **Clear owner default: use project defaults, then last picked**.
- A project pin needs both `defaultProvider` and `defaultModel` in the final session folder's `.pi/settings.json`.
- `defaultThinkingLevel` is optional (`off` when omitted) and limited to that model's levels.
- Thinking-only project settings do not change another source's pair.
- Untrusted settings use normal fallback.
- A settings-only project appears in the owner's trust flow.
- Trust affects only later new sessions, never the open one, and no project setting can grant itself trust.
- Invalid consulted trusted settings stop creation with a contained error, without a model swap.
- Known unsigned project models stay selected.
- Imports, forks, subagents, manual choices, and Lantern's own conversation keep their previous behavior.
- Extra per-project skill/prompt paths and per-project run policy are not supported yet ([project defaults](../customizing.md#project-model-defaults-for-new-sessions)) A model is always one a person chose: a default that is not signed in now stays the default (the chip shows it, and the first message says why it fails) rather than give way to another model, and with no model chosen anywhere a new session starts with none until someone picks one.
- A subscription sign-in that its provider will no longer renew (OpenAI's refusing a refresh with `invalid_grant`, say) is found when the owner opens the Providers sheet, when a subagent on another model or Lantern is about to use one of its models, or when a run fails on it: the sheet marks the provider **needs sign-in** with what the provider said, the model menu marks its models, the owner (alone) gets a notice, and subagents on other models and Lantern use none of its models until someone signs in again.
- A session on one of its models, and a subagent on that session's model, are not checked first: they try it, and their runs fail where you see them.
- **Subagent models** gets a full-height pane on the right of the owner's Providers sheet on wide screens, and comes first on phones.
- It lists every signed-in model by provider, with a box to find one when there are many: each one checked is a model HADAL may start subagents and linked sessions on.
- With none checked (the default) they run on their session's model, and with some checked they run only on those, never on the session's own model unless it is checked (see Background subagents; `subagentModels` in `~/.hadal/config.json`).
- A tap changes that one model alone, so quick taps, and two tabs at once, keep every choice.
- An allowed model that is not signed in now stays listed, marked, so it can be taken off.
- Star a model in Providers to save it as a favorite, independently of its subagent checkbox.
- **All models / Favorites** filters this list and the session/default-model picker.
- Favorite models come after the current model and before other models in the picker, within the active scope.
- Favorites belong to the signed-in person in this browser and survive reloads.
- They do not sync between devices.

## Tool search keeps the prompt lean

- Since the 0.28.2 merge, upstream's tool search replaces the fork's lean prompt: tools HADAL seldom needs wait until HADAL searches for them, and on a model whose prompt cache a changed tool list would break, the list stays as it is and HADAL calls the tool from a codemode script.
- The subagent tool waits too, except in a session that runs a router: picking the router loads it, so the router spawns its stages at once (a router session from before 0.28.2 gets it on its first search, or by picking the router again).
- The lean prompt's measurement still holds: in six days of real use (27,163 tool calls), bash, read, edit, and write made 96.5% of the calls, while the deferred tools made 0.4% and cost about 9,700 of the 15,900 tokens a request carried before anyone typed.

## One GPU, many sessions

- Requests to a llama-swap server take turns by model, so sessions and subagents on different local models stop swapping the card on every turn: requests for the model on the card go on, those for another wait and then go together, and after an answer that called tools the model keeps the card for 10 s, for the same run's next turn.
- Nothing waits longer than 60 s for its turn.
- Role names (`agent`, `router`) count as the model they stand for, read from llama-swap's `/v1/models`, which loads nothing.
- While a model loads or a request waits for its turn, the status line says so ("loading NInfer-Qwen3.8-27B…", "GPU busy").
- When someone starts writing in a session whose local model is not on the card and the card is idle, HADAL asks llama-swap to load it, so the answer does not wait for the load.
- Any other provider is untouched.
- `HADAL_GPU_LANE=0` turns the lane off.

## Waiting out provider limits

- When a provider's limit stops a run (a 429 or an overload, a Claude or ChatGPT usage window, a model's cap), HADAL waits for it to clear and goes on by itself, instead of failing.
- It waits until the reset time the provider gave (or, with none, tries again at growing intervals), then sends one request to find out.
- If that gets an answer, the sessions waiting on the same limit go on, one at a time.
- The live line says what HADAL waits for, when it tries next, and when the limit resets, with **Retry now**.
- **Stop** or **Interrupt** end the wait at once, and a message you send meanwhile waits in the queue as always.
- The session's square is a hollow square with a dot, also on peek tiles, and a subagent's row says it waits.
- One push goes out when a wait of ten minutes or more begins (Menu → **Notifications** → **Waiting for a limit**).
- It survives a restart.
- The owner sets the longest wait (**Wait for a limit** in the Providers sheet: Off, 1, 6, 12, or 24 hours; default 6): what waits is any reset time within that longest wait, load with no time given (an ordinary 429 or an overload), which is tried again at growing intervals for up to 30 minutes, and, since 0.24.0, a plan's usage limit with no time given (OpenAI subscription sharing, Z.ai, MiniMax, OpenCode Go), which is tried again about every 15 minutes, up to the longest wait, counted from the first failure across restarts.
- What fails the run at once, with the reset in the message where there is one: a window of days (Claude's 7-day window, a Codex window of over 300 minutes), a reset after the longest wait, a usage limit that names a window of days (daily, weekly, monthly), with or without a reset time, and a sign-in that expired or billing.
- Retry now sends one try each 30 seconds.
- It never picks another model. Since 0.21.0.

## Prompt cache keeper

- On by default.
- `HADAL_CACHE_KEEPER=off` turns it off.
- While a run waits on a tool call, HADAL replays the last request that ended in a tool call, with `maxTokens` 1, at 90% of the cache's lifetime or 10 seconds early, whichever is sooner.
- It does so only when the expected savings are more than the cost.
- It keeps the 5-minute cache only: no idle warming, no 1h cache, no request with `cacheRetention` none, and no Anthropic thinking set by a token budget.
- It stops on a real cached request, when the run ends (Lantern's too), on an error, at shutdown, or after 30 minutes.
- A warm request does not wait for a provider limit.
- Its usage counts in `pi.usage` and in the spend of the person and session that were paying when it started, and spend limits are checked before each warm.
- A restart drops the warm timers and does not replay warm requests.

## OpenAI-compatible endpoints

- The owner adds an endpoint from the **OpenAI Compatible** row of the Providers list (**Add**; searching "ollama", "local", or "custom" finds it): a name, a base URL (`http://localhost:1234/v1`), and an API key, or **No key** for a local server.
- **Find models** asks the endpoint's `GET /models` and lists what it has, each with a checkbox.
- A model ID can also be typed by hand, and either way it is added.
- **Save** writes the endpoint into HADAL's `~/.pi/agent/models.json` (made, with `~/.pi/agent/`, when missing) and keeps the key in Pi's sign-ins (`auth.json`), so its models show in the model menu at once, with no restart.
- Each endpoint is a row of the list like any provider, with **Edit** (an empty key keeps the saved one; models can be found again with the saved key, at the same address only) and **Remove** (which removes its key too).
- HADAL rewrites `models.json` only when it is plain JSON that HADAL accepts, and keeps the fields that it does not set.
- A file with comments or trailing commas is left alone, with a message.

## Refresh models

- The owner can tap **Refresh models** in the menu (under App) or the Providers sheet (the refresh button beside the Subagent models heading), or run **Refresh models** from the Ctrl/⌘+K launcher.
- The same controls work on phones.
- Refresh reloads `models.json` and HADAL's sign-ins, and asks configured providers for fresh catalogs.
- The menu's row says when it is refreshing, and a notice gives the added and removed model counts, without closing the menu.
- The Providers sheet also shows the errors for individual providers.
- All connected tabs receive the updated list.
- Healthy providers finish independently of slow ones.
- Each provider has an eight-second limit.
- Running sessions keep their chosen models.
- A local model must be configured in `models.json` or registered by a HADAL-compatible extension: refresh does not load regular Pi CLI extensions or discover arbitrary local servers.
