# Performance

HADAL makes a change only if it holds or improves a measurement on the same task, model, and server. This page
records the numbers that decided changes, and how to reproduce them.

## Router start context

The tokens a router sends before the first word of every request. Measured with llama-swap's
`/api/metrics/activity`, probe "Reply with just: ok", 2026-10-11:

| Harness   | Tokens |
| --------- | ------ |
| Pi Pocket | 22,726 |
| oh-my-pi  | 15,900 |
| HADAL     | 13,226 |

## The same job

Add `subtract(a, b)` with a pytest test: plan, implement, review, one model, one GPU. Measured 2026-10-11:

| Harness                 | Wall  | Requests | Prompt tokens | Cached | Prefilled | Output | Result                 |
| ----------------------- | ----- | -------- | ------------- | ------ | --------- | ------ | ---------------------- |
| oh-my-pi                | 213 s | 41       | 685,014       | 81%    | 130K      | 20,009 | 2 passed, review clean |
| HADAL, before `wait`    | 187 s | 34       | 468,160       | 60%    | 186K      | 13,880 | 2 passed, review clean |
| HADAL, `wait`           | 179 s | 36       | 470,091       | 90%    | 47K       | 14,252 | 2 passed, review ship  |
| HADAL, all of the above | 145 s | 31       | 397,605       | 75%    | 99K       | 13,395 | 3 passed, review clean |

The last row is the median of three runs (136, 145, and 181 s). On a three-file repository most of HADAL's context
features barely fire, so the table mainly shows that they cost nothing. Server spawn time on a copy of real data
fell from 548 to 136 ms and RSS from 401 to 298 MB.

These runs used the models and versions of that date. Treat the figures as a baseline, not as a claim about the
current release. [ROADMAP.md](ROADMAP.md) sets the next comparison: the same task set against OpenCode 2, with
wall time, time to first token, prompt and output tokens, and cache rate.

## Measure a change

Run the same task before and after against the same server. Read `/api/metrics/activity` for prompt tokens, cache
hits, output, and wall time. Keep the model, the thinking level, and the engine the same. A change stays only if
the numbers hold or improve without lowering the result.

For context layout, `/context` splits the context into prompt sections, tool schemas, and history. `/context
baseline` compares the same split before and after a change.

The 2026-10-11 survey of what other harnesses do with context on local models is in
[../notes/RESEARCH.md](../notes/RESEARCH.md).
