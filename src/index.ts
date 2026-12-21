/**
 * deepseek-enhance: makes a DeepSeek model work like a careful agent.
 *
 * DeepSeek thinks adaptively, and inside an agent loop every single step looks easy, so it
 * barely thinks at the moments that decide the outcome (docs/research.md has the numbers).
 * This extension makes those moments explicit: a protocol in the system prompt, a reminder
 * before every model request, and an audit when the model tries to hand back.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { appendFileSync } from "node:fs";
import { ANALYST_SYSTEM, analysisMessage, analystInput, isTrivial } from "./intent.ts";
import { analysisReminder, auditPrompt, type ContextFact, intentReminder, PROTOCOL, workReminder } from "./prompts.ts";
import {
	AUDIT_TYPE,
	auditDue,
	clip,
	deriveRun,
	digest,
	INTENT_TYPE,
	type LooseEntry,
	type LooseMessage,
	modelMatches,
	textOf,
	userTexts,
	withEffort,
} from "./state.ts";

const NAME = "deepseek-enhance";
const SECTION = "deepseek_enhance";
/** Audits per user message. Each one runs only after new tool calls, so this bounds the loop. */
const MAX_AUDITS = 3;
const CHECKPOINT_EVERY = 12;
const SLOW_CALL_SECONDS = 90;
const REQUEST_CHARS = 4000;

const ANALYST_TIMEOUT_MS = 180_000;

const DEBUG_LOG = process.env["PI_DEEPSEEK_ENHANCE_DEBUG"];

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
	const counts = { analyses: 0, reminders: 0, diagnoses: 0, audits: 0 };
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
	const history = (ctx: ExtensionContext, messages: readonly LooseMessage[]) => {
		const all = userTexts(ctx.sessionManager.getBranch() as LooseEntry[]);
		// The newest message can reach the model before the session file: take it from the context then.
		const newest = textOf([...messages].reverse().find((message) => message.role === "user")?.content).trim();
		if (newest && all[all.length - 1] !== newest) all.push(newest);
		// A run started by a notification has no user message of its own: the last request is its context.
		const mine = runFirstUser >= 0 && runFirstUser < all.length ? all.slice(runFirstUser) : all.slice(-1);
		const shown = mine.length > 6 ? [mine[0] as string, ...mine.slice(-5)] : mine;
		return {
			requests: shown.map((text) => clip(text, REQUEST_CHARS)),
			earlier: all.slice(0, all.length - mine.length),
		};
	};

	/** Asks the model, in a call of its own, what the user's message asks for. Any failure just means no analysis. */
	const analyse = async (ctx: ExtensionContext, prompt: string, images: number): Promise<string | undefined> => {
		const model = ctx.model;
		if (!model) return undefined;
		const entries = ctx.sessionManager.getBranch() as LooseEntry[];
		const lastReply = textOf([...entries].reverse().find((entry) => entry.message?.role === "assistant" && textOf(entry.message.content).trim())?.message?.content);
		const input = analystInput(digest(userTexts(entries)), clip(lastReply.trim(), REQUEST_CHARS), clip(prompt, 5 * REQUEST_CHARS), images);
		if (ctx.hasUI) ctx.ui.setStatus(NAME, `${NAME}: reading the request…`);
		try {
			const reply = await ctx.modelRegistry
				.streamSimple(
					model,
					{ systemPrompt: ANALYST_SYSTEM, messages: [{ role: "user", content: input, timestamp: Date.now() }] },
					{ reasoning: "max", signal: AbortSignal.timeout(ANALYST_TIMEOUT_MS) },
				)
				.result();
			debug("analysis", { stop: reply.stopReason, reasoning: reply.usage.reasoning, output: reply.usage.output });
			if (reply.stopReason !== "stop") return undefined;
			pi.appendUsage?.({ kind: INTENT_TYPE, provider: reply.provider, model: reply.model, usage: reply.usage });
			const text = textOf(reply.content);
			trivialRun = isTrivial(text);
			return analysisMessage(text);
		} catch (error) {
			debug("analysis", { error: String(error) });
			return undefined;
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
		const content = await analyse(ctx, event.prompt, event.images?.length ?? 0);
		if (!content) return;
		counts.analyses++;
		return { message: { customType: INTENT_TYPE, content, display: true } };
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
		debug("request", { ...run, checkpoint, promptSource, slowSeconds });
		// The audit prompt is already the last message, and it is the instruction for this request.
		if (run.phase === "audit") return;

		const { requests, earlier } = history(ctx, messages);
		const usage = ctx.getContextUsage?.();
		const context: ContextFact | undefined = usage && usage.percent !== null ? { percent: Math.round(usage.percent), window: usage.contextWindow } : undefined;
		let text: string;
		if (run.phase === "intent") {
			const ongoing = requests.slice(0, -1);
			// No ceremony for a message the analyst found trivial, or for instructions another extension wrote.
			// A message that arrives mid-run was never analysed and always gets the brief.
			if (!run.analysed && ongoing.length === 0 && (trivialRun || promptSource === "extension")) return;
			text = run.analysed ? analysisReminder(digest(earlier), context) : intentReminder(digest(earlier), ongoing, context);
		} else {
			counts.reminders++;
			if (run.failStreak > 0) counts.diagnoses++;
			text = workReminder({
				step: run.step,
				requests,
				failStreak: run.failStreak,
				...(checkpoint ? { checkpoint: digest(earlier) } : {}),
				...(slowSeconds >= SLOW_CALL_SECONDS ? { slowSeconds } : {}),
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

	pi.on("agent_before_settle", (event, ctx) => {
		if (!active(ctx) || event.outcome !== "completed" || event.continue) return;
		const messages = event.context.contextMessages as LooseMessage[];
		const run = deriveRun(messages);
		debug("settle", { ...run, due: auditDue(run, MAX_AUDITS) });
		if (!auditDue(run, MAX_AUDITS)) return;

		const { requests, earlier } = history(ctx, messages);
		counts.audits++;
		const content = auditPrompt({
			round: run.audits + 1,
			maxRounds: MAX_AUDITS,
			messages: [...digest(earlier), ...requests],
		});
		return { entries: [...event.entries, { type: "custom_message", customType: AUDIT_TYPE, content, display: false }], continue: true };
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
				`${NAME}: ${state}\nthis session: ${counts.analyses} intent analyses, ${counts.reminders} step reminders (${counts.diagnoses} after failed calls), ${counts.audits} completion audits`,
				"info",
			);
		},
	});
}
