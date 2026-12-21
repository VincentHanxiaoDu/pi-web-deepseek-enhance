/**
 * deepseek-enhance: makes a DeepSeek model work like a careful agent.
 *
 * DeepSeek thinks adaptively, and inside an agent loop every single step looks easy, so it
 * barely thinks at the moments that decide the outcome (docs/research.md has the numbers).
 * This extension makes those moments explicit: a few principles in the system prompt, a reminder
 * before every model request, and an independent review of finished work before the run ends.
 *
 * The line between model and harness: the model judges (what the request means, what "done" is,
 * whether the result needs a review, what a gap is); the harness guarantees (that the planned
 * review happens, that the judge is not the worker, that the loop ends, and the facts the model
 * cannot see for itself).
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { ANALYST_SYSTEM, analysisMessage, analystInput, askPointsOf, isTrivial, reviewPlanOf } from "./intent.ts";
import { analysisReminder, type ContextFact, intentReminder, PROTOCOL, reviewReminder, workReminder } from "./prompts.ts";
import { evidenceLog, mergeReviews, parseReview, type Review, REVIEWERS, reviewerInput, reviewMessage } from "./review.ts";
import {
	clip,
	deriveRun,
	digest,
	INTENT_TYPE,
	type IntentDetails,
	type LooseEntry,
	type LooseMessage,
	modelMatches,
	type Picture,
	picturesOf,
	REVIEW_TYPE,
	type ReviewDetails,
	reviewDue,
	type RunState,
	stalled,
	textOf,
	userTexts,
	withEffort,
} from "./state.ts";

const NAME = "deepseek-enhance";
const SECTION = "deepseek_enhance";
const CHECKPOINT_EVERY = 12;
const SLOW_CALL_SECONDS = 90;
const REQUEST_CHARS = 4000;

/** How long one call of the extension's own may take. They bound a call, not the work: a run has no time limit. */
const ANALYST_TIMEOUT_MS = 180_000;
const REVIEW_TIMEOUT_MS = 600_000;
/** Characters of evidence log per token of the model's context window: at worst a character is a token, so this leaves the reviewer more than half its window. */
const LOG_SHARE = 0.4;
/**
 * Image data, in characters of base64, that one reviewer is sent. Providers cap the size of a
 * request (the one this was measured on rejects 32 MB), so the newest images that fit are shown.
 */
const IMAGE_CHARS = 12_000_000;

/** A text with the images it refers to, each under its label, as one user message: what a model that takes images is sent. */
const illustrated = (text: string, images: readonly { label: string; picture: Picture }[]) =>
	images.length === 0
		? text
		: [{ type: "text" as const, text }, ...images.flatMap(({ label, picture }) => [{ type: "text" as const, text: `${label}:` }, { type: "image" as const, ...picture }])];

const DEBUG_LOG = process.env["PI_DEEPSEEK_ENHANCE_DEBUG"];

/** The part of a run's state worth a log line. */
const brief = (run: RunState) => ({
	phase: run.phase,
	step: run.step,
	failStreak: run.failStreak,
	calls: run.calls,
	reviews: run.reviews.map((review) => `${review.verdict}:${review.gaps.length}`),
	plainFinal: run.plainFinal,
	analysed: run.analysed,
	reviewPlanned: run.reviewPlanned,
});

function debug(kind: string, data: Record<string, unknown>): void {
	if (!DEBUG_LOG) return;
	try {
		appendFileSync(DEBUG_LOG, `${JSON.stringify({ at: new Date().toISOString(), kind, ...data })}\n`);
	} catch {
		/* a debug log must never break a run */
	}
}

export default function deepseekEnhance(pi: ExtensionAPI): void {
	/** Off until the user switches it on in the session: it multiplies the time a run takes. */
	let enabled = false;
	/** Position, among the session's user messages, of the one that started the current run. -1: unknown. */
	let runFirstUser = -1;
	/** The request now being built is one of the steps that decide the outcome. */
	let keyStep = false;
	/** The analyst judged the message that started this run too simple to need a brief. */
	let trivialRun = false;
	/** Who sent the prompt now being handled. Prompts that another extension wrote are instructions, not language to interpret. */
	let promptSource: string | undefined;
	/** Longest tool call since the last model request, in seconds. */
	let slowest = 0;
	const counts = { analyses: 0, reminders: 0, diagnoses: 0, reviews: 0 };
	/**
	 * A run without a user interface (a subagent, print mode) has nobody to type the command, so there
	 * the environment is the switch. Unset, such runs are left alone: their caller waits on the run,
	 * reads its last message, and usually steers the model with a harness of its own.
	 */
	const headless = process.env["PI_DEEPSEEK_ENHANCE_HEADLESS"] === "1";

	const active = (ctx: ExtensionContext, model = ctx.model) => (ctx.hasUI ? enabled : headless) && modelMatches(model) && pi.getActiveTools().length > 0;

	const sync = (ctx: ExtensionContext, model = ctx.model) => {
		if (ctx.hasUI) ctx.ui.setStatus(NAME, active(ctx, model) ? NAME : undefined);
	};

	/** This run's user messages (the request and its mid-run corrections) and everything the user said before. */
	const history = (ctx: ExtensionContext, messages: readonly LooseMessage[], chars = REQUEST_CHARS) => {
		const all = userTexts(ctx.sessionManager.getBranch() as LooseEntry[]);
		// The newest message can reach the model before the session file: take it from the context then.
		const newest = textOf([...messages].reverse().find((message) => message.role === "user")?.content).trim();
		if (newest && all[all.length - 1] !== newest) all.push(newest);
		// A run started by a notification has no user message of its own: the last request is its context.
		const mine = runFirstUser >= 0 && runFirstUser < all.length ? all.slice(runFirstUser) : all.slice(-1);
		const shown = mine.length > 6 ? [mine[0] as string, ...mine.slice(-5)] : mine;
		return {
			requests: shown.map((text) => clip(text, chars)),
			earlier: all.slice(0, all.length - mine.length),
		};
	};

	/**
	 * Asks the model, in a call of its own, what the user's message asks for and whether the result
	 * will need a review. Any failure just means no analysis.
	 */
	const analyse = async (ctx: ExtensionContext, prompt: string, pictures: readonly Picture[]): Promise<{ content: string; details: IntentDetails } | undefined> => {
		const model = ctx.model;
		if (!model) return undefined;
		// The analyst reads what the user sent, images included, when the model can.
		const shown = model.input.includes("image") ? pictures.map((picture, index) => ({ label: `image ${index + 1}`, picture })) : [];
		const entries = ctx.sessionManager.getBranch() as LooseEntry[];
		const lastReply = textOf([...entries].reverse().find((entry) => entry.message?.role === "assistant" && textOf(entry.message.content).trim())?.message?.content);
		const input = analystInput(digest(userTexts(entries)), clip(lastReply.trim(), REQUEST_CHARS), clip(prompt, 5 * REQUEST_CHARS), pictures.length, shown.length > 0);
		if (ctx.hasUI) ctx.ui.setStatus(NAME, `${NAME}: reading the request…`);
		try {
			const reply = await ctx.modelRegistry
				.streamSimple(
					model,
					{ systemPrompt: ANALYST_SYSTEM, messages: [{ role: "user", content: illustrated(input, shown), timestamp: Date.now() }] },
					{ reasoning: "max", signal: AbortSignal.timeout(ANALYST_TIMEOUT_MS) },
				)
				.result();
			debug("analysis", { stop: reply.stopReason, reasoning: reply.usage.reasoning, output: reply.usage.output });
			if (reply.stopReason !== "stop") return undefined;
			pi.appendUsage?.({ kind: INTENT_TYPE, provider: reply.provider, model: reply.model, usage: reply.usage });
			const text = textOf(reply.content);
			trivialRun = isTrivial(text);
			const content = analysisMessage(text);
			const plan = reviewPlanOf(text);
			const ask = askPointsOf(text);
			return content ? { content, details: { ...(plan === undefined ? {} : { review: plan }), ...(ask.length > 0 ? { ask } : {}) } } : undefined;
		} catch (error) {
			debug("analysis", { error: String(error) });
			return undefined;
		} finally {
			sync(ctx);
		}
	};

	/**
	 * Puts finished work before judges that did not do it: every reviewer at once, each with its one
	 * question. A reviewer that gives no verdict is asked once more. A string: why no verdict could be had.
	 */
	const review = async (ctx: ExtensionContext, input: ReturnType<typeof illustrated>): Promise<Review | string> => {
		const model = ctx.model;
		if (!model) return "no model is selected";
		if (ctx.hasUI) ctx.ui.setStatus(NAME, `${NAME}: reviewing the work…`);
		// One deadline for the whole review, retries included: pi cannot cancel it when the user aborts.
		const signal = AbortSignal.timeout(REVIEW_TIMEOUT_MS);
		const ask = async (reviewer: (typeof REVIEWERS)[number]): Promise<Review | string> => {
			let failure = "the review timed out";
			for (let attempt = 1; attempt <= 2 && !signal.aborted; attempt++) {
				try {
					const reply = await ctx.modelRegistry
						.streamSimple(model, { systemPrompt: reviewer.system, messages: [{ role: "user", content: input, timestamp: Date.now() }] }, { reasoning: "max", signal })
						.result();
					debug("reviewer", { reviewer: reviewer.name, attempt, stop: reply.stopReason, reasoning: reply.usage.reasoning, output: reply.usage.output });
					pi.appendUsage?.({ kind: REVIEW_TYPE, provider: reply.provider, model: reply.model, usage: reply.usage });
					const parsed = reply.stopReason === "stop" ? parseReview(textOf(reply.content)) : undefined;
					if (parsed) return parsed;
					failure = reply.stopReason === "stop" ? `the "${reviewer.name}" reviewer gave no verdict` : `the "${reviewer.name}" reviewer's call ended with "${reply.stopReason}"`;
				} catch (error) {
					debug("reviewer", { reviewer: reviewer.name, attempt, error: String(error) });
					failure = `the "${reviewer.name}" reviewer's call failed: ${String(error)}`;
				}
			}
			return failure;
		};
		try {
			return mergeReviews(await Promise.all(REVIEWERS.map(ask)));
		} finally {
			sync(ctx);
		}
	};

	const restore = (ctx: ExtensionContext) => {
		enabled = false;
		for (const entry of ctx.sessionManager.getBranch()) {
			if (entry.type === "custom" && entry.customType === NAME) enabled = (entry.data as { enabled?: boolean } | undefined)?.enabled === true;
		}
		runFirstUser = -1;
		sync(ctx);
	};
	pi.on("session_start", (_event, ctx) => restore(ctx));
	pi.on("session_tree", (_event, ctx) => restore(ctx));
	pi.on("model_select", (event, ctx) => sync(ctx, event.model));
	pi.on("input", (event) => {
		promptSource = event.source;
	});
	pi.on("tool_execution_end", (event) => {
		slowest = Math.max(slowest, Math.round((event.durationMs ?? 0) / 1000));
	});

	pi.on("before_agent_start", async (event, ctx) => {
		const sections = event.systemPromptOptions.sections;
		if (!active(ctx)) {
			delete sections[SECTION];
			return;
		}
		sections[SECTION] = PROTOCOL;
		// The prompt is not in the session yet, so the count is the index it will get.
		runFirstUser = userTexts(ctx.sessionManager.getBranch() as LooseEntry[]).length;
		trivialRun = false;
		if (event.messageType !== "user" || !event.prompt.trim() || promptSource === "extension") return;
		const analysis = await analyse(ctx, event.prompt, picturesOf(event.images));
		if (!analysis) return;
		counts.analyses++;
		return { message: { customType: INTENT_TYPE, content: analysis.content, display: true, details: analysis.details } };
	});

	pi.on("context", (event, ctx) => {
		keyStep = false;
		const slowSeconds = slowest;
		slowest = 0;
		if (!active(ctx)) return;
		const messages = event.messages as LooseMessage[];
		const run = deriveRun(messages);
		const checkpoint = run.phase === "work" && run.step > 0 && run.step % CHECKPOINT_EVERY === 0;
		keyStep = run.phase !== "work" || run.failStreak > 0 || checkpoint;
		debug("request", { ...brief(run), checkpoint, promptSource, slowSeconds });

		const { requests, earlier } = history(ctx, messages);
		const usage = ctx.getContextUsage?.();
		const context: ContextFact | undefined = usage && usage.percent !== null ? { percent: Math.round(usage.percent), window: usage.contextWindow } : undefined;
		let text: string;
		if (run.phase === "review") {
			// The review itself is the last message, where the user can read it too; this says what to do with it.
			const last = run.reviews[run.reviews.length - 1];
			text = reviewReminder({ round: run.reviews.length, stalled: last?.verdict === "stalled", ...(context ? { context } : {}) });
		} else if (run.phase === "intent") {
			const ongoing = requests.slice(0, -1);
			// No ceremony for a message the analyst found trivial, or for instructions another extension wrote.
			// A message that arrives mid-run was never analysed and always gets the brief.
			if (!run.analysed && ongoing.length === 0 && (trivialRun || promptSource === "extension")) return;
			text = run.analysed ? analysisReminder(digest(earlier), context, run.reviewPlanned !== false) : intentReminder(digest(earlier), ongoing, context);
		} else {
			counts.reminders++;
			if (run.failStreak > 0) counts.diagnoses++;
			text = workReminder({
				step: run.step,
				requests,
				failStreak: run.failStreak,
				...(checkpoint ? { checkpoint: digest(earlier) } : {}),
				...(slowSeconds >= SLOW_CALL_SECONDS ? { slowSeconds } : {}),
				ask: run.askPoints,
				...(context ? { context } : {}),
			});
		}
		debug("reminder", { phase: run.phase, chars: text.length });
		// Not persisted: only the newest reminder ever sits in the context, at its very end.
		return { messages: [...event.messages, { role: "user", content: [{ type: "text", text }], timestamp: Date.now() }] };
	});

	pi.on("before_provider_request", (event, ctx) => {
		if (!keyStep) return;
		keyStep = false;
		// Only to a level this model's configuration names: a provider may reject a value it does not know.
		const max = ctx.model?.thinkingLevelMap?.max;
		if (typeof max !== "string") return;
		const raised = withEffort(event.payload, max);
		if (raised) debug("effort", { to: max });
		return raised;
	});

	pi.on("agent_before_settle", async (event, ctx) => {
		if (!active(ctx) || event.outcome !== "completed" || event.continue) return;
		const messages = event.context.contextMessages as LooseMessage[];
		const run = deriveRun(messages);
		const due = reviewDue(run);
		debug("settle", { ...brief(run), due });
		if (!due) return;

		// The judge reads the request as fully as the analyst did, and as much of the log as leaves it room to think.
		const { requests, earlier } = history(ctx, messages, 5 * REQUEST_CHARS);
		const logChars = Math.floor((ctx.model?.contextWindow ?? 128_000) * LOG_SHARE);
		// The judges see what the worker saw: the user's images first, then the newest the calls returned.
		const sees = ctx.model?.input.includes("image") === true;
		const asked = (sees ? run.requestPictures : []).map((picture, index) => ({ label: `request image ${index + 1}`, picture }));
		const evidence = evidenceLog(run.run, logChars, sees ? IMAGE_CHARS - asked.reduce((total, { picture }) => total + picture.data.length, 0) : 0);
		const round = run.reviews.length + 1;
		const previous = run.reviews[run.reviews.length - 1];
		const input = reviewerInput({
			earlier: digest(earlier),
			replyBefore: clip(run.replyBefore, REQUEST_CHARS),
			requests,
			requestImages: asked.length,
			criteria: run.criteria,
			previousGaps: previous?.gaps ?? [],
			finalAnswer: run.finalAnswer,
			log: evidence.text,
		});
		const outcome = await review(ctx, illustrated(input, [...asked, ...evidence.images]));
		counts.reviews++;
		let details: ReviewDetails;
		let text = "";
		if (typeof outcome === "string") {
			// A review that cannot be had does not hold the user's answer hostage, and it is not passed off as one that passed.
			details = { verdict: "error", gaps: [] };
			text = outcome;
		} else if (outcome.verdict === "pass") {
			details = { verdict: "pass", gaps: [] };
			text = outcome.text;
		} else {
			const gapCounts = [...run.reviews.filter((earlierReview) => earlierReview.verdict === "revise").map((earlierReview) => earlierReview.gaps.length), outcome.gaps.length];
			details = { verdict: stalled(gapCounts) ? "stalled" : "revise", gaps: outcome.gaps };
		}
		debug("review", { round, verdict: details.verdict, gaps: details.gaps.length, images: asked.length + evidence.images.length });
		// Sent as a message, not returned as a boundary entry: a client draws a message as it arrives,
		// and an entry only when it next reads the session. pi appends it once this boundary is done.
		pi.sendMessage({ customType: REVIEW_TYPE, content: reviewMessage(details, round, text), display: true, details }, { triggerTurn: false });
		return details.verdict === "revise" || details.verdict === "stalled" ? { continue: true } : undefined;
	});

	pi.registerCommand(NAME, {
		description: "Careful-agent mode for DeepSeek models: on | off | status",
		getArgumentCompletions: (prefix) => {
			const items = ["on", "off", "status"].filter((value) => value.startsWith(prefix.trim())).map((value) => ({ value, label: value }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();
			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
				pi.appendEntry(NAME, { enabled });
				sync(ctx);
			} else if (arg !== "" && arg !== "status") {
				ctx.ui.notify(`Usage: /${NAME} on | off | status`, "warning");
				return;
			}
			const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "no model";
			const state = !enabled
				? `off (switch it on for this session with /${NAME} on)`
				: active(ctx)
					? `on, active for ${model} (thinking: ${pi.getThinkingLevel()}${pi.getThinkingLevel() === "max" ? "" : "; key steps are raised to max"})`
					: modelMatches(ctx.model)
						? `on, idle: no tools are active`
						: `on, idle: ${model} is not a DeepSeek model`;
			ctx.ui.notify(
				`${NAME}: ${state}\nthis session: ${counts.analyses} intent analyses, ${counts.reminders} step reminders (${counts.diagnoses} after failed calls), ${counts.reviews} reviews`,
				"info",
			);
		},
	});
}
