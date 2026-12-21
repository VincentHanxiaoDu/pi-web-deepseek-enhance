# pi-web-deepseek-enhance

Makes a DeepSeek model work like a careful agent in pi and PI WEB. It trades tokens and time for
certainty: the model reads the request properly before it starts, checks instead of assuming,
diagnoses a failed call before the next one, and keeps going until the work is done and verified.

It is off until you switch it on in a session, and it works only while that session's model name
contains `deepseek`. With any other model it does nothing.

## What it does

| when | what happens |
|---|---|
| a user message arrives | A separate model call, at full reasoning effort, reads the message phrase by phrase and writes an intent analysis: requirements, constraints, open points, and what "done" will look like. It is shown in the conversation and is the checklist for the run. |
| before every model request | A short reminder at the end of the context: the user's words verbatim, four questions to settle before the next action (what did the last result show, what is known and what is assumed, is this the direct way, does a change rest on a guess), and the measured context usage, so that the model does not cut work short to save a window it wrongly believes is full. It is not stored: only the newest one is ever in the context. |
| after a failed tool call | The reminder asks for the exact error, its cause and the assumption that was false, before any retry. Three failed rounds in a row: stop and change approach. |
| every 12 steps | A checkpoint: every requirement, done or not, and the user's earlier messages to re-read. |
| the model hands back after doing work | A completion audit: each requirement with its evidence, each claim re-checked against the present state, constraints, and whether work was left undone. Unfinished work is continued; the reply to the audit is the final answer. At most three audits per user message, and a second one only after real further work. |
| all the time | A protocol in the system prompt: understand before acting, evidence instead of assumption, prepare before changing anything, diagnose failures, finish the job, verify before saying "done". |

The requests that decide the outcome (the first one, the one after a failure, checkpoints, the
audit) are sent with reasoning effort `max` even when the session runs lower. Everything is
general: nothing in it knows about a kind of task.

`docs/research.md` has the measurements behind each rule.

## Install

```bash
pi install git:github.com/VincentHanxiaoDu/pi-web-deepseek-enhance
```

Sessions that are already open pick it up after `/reload`. PI WEB needs no restart. It needs pi
1.5.2 or newer.

## Use

```
/deepseek-enhance on         switch on for this session
/deepseek-enhance off
/deepseek-enhance            show the state
```

Every session starts with it off. The switch belongs to the session and survives reload and
resume. While it is active the footer shows `deepseek-enhance`.

Runs without a user interface (subagents, `pi -p`) have nobody to type the command. They are left
alone unless `PI_DEEPSEEK_ENHANCE_HEADLESS=1` is set: their caller waits on the run, reads its last
message, and usually steers the model itself. The variable is inherited, so the agents such a run
starts get it as well. `PI_DEEPSEEK_ENHANCE_DEBUG=/path/file.jsonl` logs every decision the
extension makes.

## Cost and limits

Measured against the bare model at `max` (details in `docs/research.md`):

- Small, well-specified tasks: three times the wall time and eight times the reasoning tokens, for
  the same result. The bare model already passes them.
- A request that cannot be carried out without asking: the bare model guessed in 5 of 5 runs, with
  the extension it asked in 28 of 33. It still guesses sometimes.
- The rate of failed tool calls does not drop. What changes is that the model reasons after every
  failure instead of after half of them.
- The model checks more, and some of that checking leaves the project: on a real machine an
  enhanced run inspected the machine's own services. The extension adds text and one extra turn;
  it does not restrict any tool.
- On an open-ended goal it does not know when to stop. One real session whose user had asked for
  "review, and loop until the review passes" ran for eight hours, until an outside limit ended it:
  the critics, briefed by the model itself with no bar for passing, never passed anything, and the
  audit sent the model back twice when it tried to hand over. There is no time limit: the extension only stops sending the model back after three
  audits per message. Watch long runs.
- Other packages keep their say in the system prompt. One that asks for the smallest possible
  change pulls against "finish and verify".

## Development

```bash
npm install
npm run check                                    # typecheck and unit tests
# trap tasks, bare and enhanced, against a real model
BENCH_MODEL=provider/model:max PI_BIN="$(command -v node) /path/to/pi/dist/cli.js" node bench/run.mjs --trials 3
```

The benchmark runs every agent in a throwaway podman container (see the header of `bench/run.mjs`).
Do not switch that off on a machine you care about: an agent that cannot find an answer goes
looking for it.
