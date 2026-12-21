# pi-web-deepseek-enhance

Makes a DeepSeek model work like a careful agent in pi and PI WEB. It trades tokens and time for
certainty: the model reads the request properly before it starts, checks instead of assuming,
diagnoses a failed call before the next one, and keeps going until the work is done and has
passed a review by judges that did not do it.

It is off until you switch it on in a session, and it works only while that session's model name
contains `deepseek`. With any other model it does nothing.

## What it does

| when | what happens |
|---|---|
| a user message arrives | A separate model call, at full reasoning effort, reads the message phrase by phrase and writes an intent analysis: requirements, constraints, open points, what "done" will look like, and whether the result needs an independent review before it is handed back (`REVIEW: yes` or `no`, with the reason). The analyst is shown the images the user sent. The analysis appears in the conversation and is the checklist for the run. |
| before every model request | A short reminder at the end of the context: the user's words verbatim, the points the analysis left to the user (before a step that depends on one and is hard to undo: ask), four questions to settle before the next action (what did the last result show, what is known and what is assumed, is this the direct way, does a change rest on a guess), and the measured context usage, so that the model does not cut work short to save a window it wrongly believes is full. It is not stored: only the newest one is ever in the context. |
| after a failed tool call | The reminder asks for the exact error, its cause and the assumption that was false, before any retry. Three failed rounds in a row: stop and change approach. |
| every 12 steps | A checkpoint: every requirement, done or not, and the user's earlier messages to re-read. |
| the model hands back | The review the model planned, enforced by the extension (without a plan: whenever tools were used). Two reviewers, each a separate model call with a fresh context and one question, asked at the same time. One: is everything the user asked for done and proven, inside the constraints, with no decision taken that was the user's to make? The other: is every statement in the final answer true? They are given what the worker had: the user's words and images, the analysis written before the work began, the final answer, and the log of every tool call with what it returned, images included. They do not see the worker's reasoning. The review is shown in the conversation; its gaps go back to the model, and the next answer is reviewed again. |
| all the time | Seven principles in the system prompt, about 240 words: what was not observed is unknown; never present a guess as a fact; do all of what was asked and nothing beyond it; do not decide for the user; find the cause of a failure before the next attempt; keep working until every part is done and proven; send independent calls together and dependent ones in order. |

The review has no limit on rounds and none on findings. It ends when both reviewers pass the work,
or when two rounds in a row bring no progress; the open gaps then go to the user, stated plainly.

The requests that decide the outcome (the first one, the one after a failure, checkpoints, the one
after a review) are sent with reasoning effort `max` even when the session runs lower, and so are
the extension's own calls. Everything is general: nothing in it knows about a kind of task. What
is specific to a task (what "done" means, whether to review) the model writes itself, per request.

## Who decides what

The model judges. The harness guarantees.

| the model decides | the extension guarantees |
|---|---|
| what the request means and what "done" is | that this is written down before the first step, by a call that does nothing else, and kept in the session where the worker does not edit it |
| whether the result needs a review | that a planned review happens, whatever the worker thinks of its own work |
| what a gap is | that the judges are not the worker, and judge from the record of what was run, not from the worker's account of it |
| how to close a gap; which calls are independent | that the loop ends; and the facts the model cannot see: context usage, how long a call ran, how many rounds failed in a row |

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

Measured against the bare model at `max`, on thirteen small tasks in containers (details in
`docs/research.md`):

- Time. Small, well-specified tasks take about six times as long, for the same result: the bare
  model already passes them. About two fifths of that is the review, 19 seconds a round at the
  median. The reasoning tokens go from 28 k to 700 k, most of them the reviewers'.
- A request that cannot be carried out without asking: the bare model guessed in 5 of 5 runs.
  With the extension it asked in 28 of 30, and in 20 of 20 since the points left to the user are
  repeated before every step. Twenty runs do not show that it never guesses.
- What the reviewers find. On recorded hand-backs they rejected 60 of 60 from which the
  verification had been removed. They also found a statement that the log contradicts or does not
  show in about one final report in five that had passed its task's checker. In live runs 89 of
  107 reviewed requests passed at once, 17 after one to three more rounds, and 1 ended with its
  open gaps handed to the user.
- What they miss. A guess they find plausible: of fourteen recorded runs that deleted an account
  on a guess, they rejected nine. And the review comes after the act. It cannot undo a
  deletion; it can only make the model say what it did.
- The reviewers judge from the record. They see every image the user sent and every image a call
  returned to the worker (the newest that fit in 12 MB when there are many), but they open no
  file and run nothing themselves. A picture the worker never looked at is not evidence.
- A review in flight cannot be interrupted with Escape, because pi gives an extension no abort
  signal at that point. It ends by itself, after ten minutes at the latest. When a reviewer cannot
  be reached, the answer goes through with a note that the review did not run.
- The loop ends on lack of progress, not on a count: two rounds in a row that do not bring the
  number of gaps to a new low. This has been tried on small tasks only. On a long, open-ended
  goal, watch it.
- The rate of failed tool calls does not drop. What changes is that the model reasons after every
  failure instead of after half of them.
- The model checks more, and some of that checking leaves the project. When it cannot tell what
  the user means it searches the machine, the harness's own files included, as the bare model
  does. The extension adds text and extra turns. It refuses no call: it is meant to add to what
  the model does, not to take away from what it can do.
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
