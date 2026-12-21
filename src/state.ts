/**
 * Pure derivations. Nothing here remembers anything: every decision is recomputed from the
 * messages pi hands over, so a reload, a resume or a compaction cannot leave stale state behind.
 */

export const REVIEW_TYPE = "deepseek-enhance-review";
export const INTENT_TYPE = "deepseek-enhance-intent";

/** The fields of pi's message union that the decisions below read. */
export interface LooseMessage {
	role: string;
	content?: unknown;
	customType?: string;
	details?: unknown;
	isError?: boolean;
	stopReason?: string;
	toolCallId?: string;
}

/** What the model planned for a request before working on it. Stored with the intent analysis. */
export interface IntentDetails {
	review?: boolean;
	/** The open points that the analysis leaves to the user. */
	ask?: string[];
}

/** An image as pi carries it in a message. */
export interface Picture {
	data: string;
	mimeType: string;
}

export function picturesOf(content: unknown): Picture[] {
	if (!Array.isArray(content)) return [];
	return content.filter((part) => part?.type === "image" && typeof part.data === "string").map((part) => ({ data: part.data, mimeType: String(part.mimeType) }));
}

/**
 * One review of finished work. Stored with the review message.
 * stalled: gaps remain and two rounds brought no progress. error: the reviewer call failed.
 */
export interface ReviewDetails {
	verdict: "pass" | "revise" | "stalled" | "error";
	gaps: string[];
}

export interface LooseEntry {
	type: string;
	message?: LooseMessage;
}

export function textOf(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((part) => (part?.type === "text" && typeof part.text === "string" ? part.text : "")).join("");
}

function toolCalls(message: LooseMessage): string[] {
	return Array.isArray(message.content) ? message.content.filter((part) => part?.type === "toolCall").map((part) => String(part.name)) : [];
}

const isReview = (message: LooseMessage) => message.role === "custom" && message.customType === REVIEW_TYPE;
const reviewOf = (message: LooseMessage): ReviewDetails => {
	const details = message.details as Partial<ReviewDetails> | undefined;
	return { verdict: details?.verdict ?? "error", gaps: Array.isArray(details?.gaps) ? details.gaps : [] };
};
/** Extension notes, prompt patches and summaries sit between the turns without being part of them. */
const isTurn = (message: LooseMessage) => message.role === "user" || message.role === "assistant" || message.role === "toolResult";

export interface RunState {
	/** intent: about to answer a user message. review: about to answer a review that found gaps. work: any later step. */
	phase: "intent" | "work" | "review";
	/** Model responses since the last user message. */
	step: number;
	/** Consecutive most-recent tool rounds that contained a failed call. */
	failStreak: number;
	/** Tool calls of the whole run. */
	calls: number;
	/** The reviews of this run, oldest first. */
	reviews: ReviewDetails[];
	/** The run ended on an ordinary text answer, not on a tool call. */
	plainFinal: boolean;
	/** The text of that answer. */
	finalAnswer: string;
	/** An intent analysis of the last user message is in the conversation. */
	analysed: boolean;
	/** The run's newest intent analysis: the criteria the work is reviewed against. */
	criteria: string;
	/** Whether the model planned a review when it read the request. Undefined: it made no plan. */
	reviewPlanned: boolean | undefined;
	/** The open points that analysis leaves to the user. */
	askPoints: readonly string[];
	/** The images the user sent with the run's messages. */
	requestPictures: readonly Picture[];
	/** The messages of the whole run. */
	run: readonly LooseMessage[];
	/** What the agent last said before the run: what a short request ("do it") points at. */
	replyBefore: string;
}

const isIntent = (message: LooseMessage) => message.role === "custom" && message.customType === INTENT_TYPE;
const callCount = (messages: readonly LooseMessage[]) => messages.reduce((total, message) => total + (message.role === "assistant" ? toolCalls(message).length : 0), 0);

/**
 * Where the run began that the user message at `start` belongs to. A message sent while the agent
 * was working corrects the run, it does not begin one: what was planned and observed before it
 * still counts when the work is reviewed.
 */
function originOf(messages: readonly LooseMessage[], start: number): number {
	let origin = start;
	while (origin > 0) {
		let before = origin - 1;
		for (; before >= 0 && messages[before]?.role !== "assistant" && messages[before]?.role !== "toolResult"; before--) {
			// Messages sent one after the other, with no answer between them, are one request.
			if (messages[before]?.role === "user") origin = before;
		}
		// The agent had handed back, or nothing came before: this message began the run.
		if (messages[before]?.role !== "toolResult") break;
		while (before >= 0 && messages[before]?.role !== "user") before--;
		origin = before;
	}
	return origin;
}

export function deriveRun(messages: readonly LooseMessage[]): RunState {
	let start = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]?.role === "user") {
			start = i;
			break;
		}
	}
	const run = messages.slice(start + 1);
	let step = 0;
	const reviews: ReviewDetails[] = [];
	const rounds: boolean[] = [];
	for (const message of run) {
		if (message.role === "assistant") {
			step++;
			if (toolCalls(message).length > 0) rounds.push(false);
		} else if (message.role === "toolResult") {
			if (message.isError && rounds.length > 0) rounds[rounds.length - 1] = true;
		} else if (isReview(message)) {
			reviews.push(reviewOf(message));
		}
	}
	let failStreak = 0;
	for (let i = rounds.length - 1; i >= 0 && rounds[i]; i--) failStreak++;

	// Other extensions may append their own notes after the user's prompt or after a review; the model still answers that.
	const lastSpoken = [...run].reverse().find(isTurn);
	const newest = [...run].reverse().find((message) => isTurn(message) || isReview(message));
	const open = newest !== undefined && isReview(newest) && ["revise", "stalled"].includes(reviewOf(newest).verdict);
	const phase = open ? "review" : start >= 0 && lastSpoken === undefined ? "intent" : "work";
	const lastAssistant = [...run].reverse().find((message) => message.role === "assistant");
	const plainFinal =
		lastAssistant !== undefined && lastAssistant.stopReason === "stop" && toolCalls(lastAssistant).length === 0 && lastSpoken === lastAssistant;
	const origin = originOf(messages, start);
	const whole = messages.slice(origin + 1);
	const replyBefore = textOf(
		messages
			.slice(0, Math.max(origin, 0))
			.reverse()
			.find((message) => message.role === "assistant" && textOf(message.content).trim())?.content,
	).trim();
	const intent = [...whole].reverse().find(isIntent);
	const plan = intent?.details as IntentDetails | undefined;
	return {
		phase,
		step,
		failStreak,
		calls: callCount(whole),
		reviews,
		plainFinal,
		finalAnswer: plainFinal ? textOf(lastAssistant?.content).trim() : "",
		analysed: run.some(isIntent),
		criteria: textOf(intent?.content).trim(),
		reviewPlanned: plan?.review,
		askPoints: Array.isArray(plan?.ask) ? plan.ask : [],
		requestPictures: messages
			.slice(Math.max(origin, 0))
			.filter((message) => message.role === "user")
			.flatMap((message) => picturesOf(message.content)),
		run: whole,
		replyBefore,
	};
}

/**
 * Whether finished work goes to the reviewers before the run ends.
 *
 * The model decides, when it reads the request, whether the result needs a review; when it made
 * no plan, work done with tools is reviewed. After that every new answer is reviewed, with no
 * fixed number of rounds: the loop ends when a review passes, or when two rounds in a row bring no
 * progress (the review that finds this is marked stalled, and the answer to it is the last).
 */
export function reviewDue(state: RunState): boolean {
	if (!state.plainFinal || state.reviewPlanned === false) return false;
	const last = state.reviews[state.reviews.length - 1];
	return last ? last.verdict === "revise" : state.reviewPlanned === true || state.calls > 0;
}

/**
 * True when the newest two reviews both failed to beat the best gap count reached before them.
 * This, not a round limit, is what ends a loop that is going nowhere: every two rounds the count
 * must reach a new low, so a run with n gaps is reviewed at most 2n + 1 times.
 */
export function stalled(gapCounts: readonly number[]): boolean {
	// With fewer than three rounds there is nothing before the last two: the minimum of nothing is Infinity.
	const best = Math.min(...gapCounts.slice(0, -2));
	return gapCounts.slice(-2).every((count) => count >= best);
}

/** Every user message on the session branch, oldest first. Survives compaction, unlike the model context. */
export function userTexts(entries: readonly LooseEntry[]): string[] {
	const texts: string[] = [];
	for (const entry of entries) {
		if (entry.type !== "message" || entry.message?.role !== "user") continue;
		const text = textOf(entry.message.content).trim();
		if (text) texts.push(text);
	}
	return texts;
}

/** Keeps the head and the tail: instructions sit at both ends of a long message. */
export function clip(text: string, max: number): string {
	if (text.length <= max) return text;
	const tail = Math.floor(max / 4);
	return `${text.slice(0, max - tail)} […${text.length - max} chars omitted…] ${text.slice(-tail)}`;
}

// Standing rules ("never restart X", "always use Y") are what a long session forgets first.
const DIRECTIVE = /不要|别再|不能|不准|不许|禁止|必须|一定要|务必|永远|以后|每次|只能|记住|\bnever\b|\balways\b|\bdo not\b|\bdon't\b|\bmust\b|from now on|make sure|\bremember\b/i;

/**
 * Earlier user messages, compacted for re-reading: one line each, repeats folded, and when the
 * list is too long the oldest messages without a standing rule go first.
 */
export function digest(texts: readonly string[], maxItems = 40, maxChars = 500): string[] {
	const lastIndex = new Map<string, number>();
	const count = new Map<string, number>();
	texts.forEach((text, index) => {
		const line = text.replace(/\s+/g, " ").trim();
		lastIndex.set(line, index);
		count.set(line, (count.get(line) ?? 0) + 1);
	});
	let kept = [...lastIndex.entries()].sort((a, b) => a[1] - b[1]).map(([line]) => line);
	if (kept.length > maxItems) {
		let surplus = kept.length - maxItems;
		const dropped = new Set<string>();
		for (const wantDirective of [false, true]) {
			for (const line of kept) {
				if (surplus === 0) break;
				if (DIRECTIVE.test(line) === wantDirective) {
					dropped.add(line);
					surplus--;
				}
			}
		}
		kept = kept.filter((line) => !dropped.has(line));
	}
	return kept.map((line) => {
		const times = count.get(line) ?? 1;
		return clip(line, maxChars) + (times > 1 ? ` (sent ${times} times)` : "");
	});
}

export function modelMatches(model: { id?: string; name?: string; provider?: string } | undefined): boolean {
	return model !== undefined && /deepseek/i.test(`${model.provider ?? ""}/${model.id ?? ""} ${model.name ?? ""}`);
}

/**
 * Raises the reasoning effort of one request, in whichever of the three wire formats the
 * payload uses. Returns undefined when the payload carries no effort field or thinking is off.
 */
export function withEffort(payload: unknown, effort: string): unknown {
	if (typeof payload !== "object" || payload === null) return undefined;
	const body = payload as Record<string, unknown>;
	const skip = (value: unknown) => typeof value !== "string" || value === "none" || value === effort;
	if ("reasoning_effort" in body) return skip(body["reasoning_effort"]) ? undefined : { ...body, reasoning_effort: effort };
	for (const key of ["reasoning", "output_config"]) {
		const nested = body[key];
		if (typeof nested === "object" && nested !== null && "effort" in nested) {
			return skip((nested as Record<string, unknown>)["effort"]) ? undefined : { ...body, [key]: { ...nested, effort } };
		}
	}
	return undefined;
}
