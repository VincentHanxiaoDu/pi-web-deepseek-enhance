/**
 * Pure derivations. Nothing here remembers anything: every decision is recomputed from the
 * messages pi hands over, so a reload, a resume or a compaction cannot leave stale state behind.
 */

export const AUDIT_TYPE = "deepseek-enhance-audit";
export const INTENT_TYPE = "deepseek-enhance-intent";

/** The fields of pi's message union that the decisions below read. */
export interface LooseMessage {
	role: string;
	content?: unknown;
	customType?: string;
	isError?: boolean;
	stopReason?: string;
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

const EDIT_TOOLS = new Set(["edit", "write", "apply_patch", "multiedit"]);

const isAudit = (message: LooseMessage) => message.role === "custom" && message.customType === AUDIT_TYPE;
/** Extension notes, prompt patches and summaries sit between the turns without being part of them. */
const isTurn = (message: LooseMessage) => message.role === "user" || message.role === "assistant" || message.role === "toolResult";

export interface RunState {
	/** intent: about to answer a user message. audit: about to answer our audit. work: any later step. */
	phase: "intent" | "work" | "audit";
	/** Model responses since the last user message. */
	step: number;
	/** Consecutive most-recent tool rounds that contained a failed call. */
	failStreak: number;
	/** Audits already sent since the last user message. */
	audits: number;
	/** Tool calls since the later of the last user message and the last audit. */
	callsSinceCheck: number;
	/** File-editing tool calls in that same span. */
	editsSinceCheck: number;
	/** The run ended on an ordinary text answer, not on a tool call. */
	plainFinal: boolean;
	/** An intent analysis of the last user message is in the conversation. */
	analysed: boolean;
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
	let audits = 0;
	let callsSinceCheck = 0;
	let editsSinceCheck = 0;
	const rounds: boolean[] = [];
	for (const message of run) {
		if (message.role === "assistant") {
			step++;
			const calls = toolCalls(message);
			callsSinceCheck += calls.length;
			editsSinceCheck += calls.filter((name) => EDIT_TOOLS.has(name)).length;
			if (calls.length > 0) rounds.push(false);
		} else if (message.role === "toolResult") {
			if (message.isError && rounds.length > 0) rounds[rounds.length - 1] = true;
		} else if (isAudit(message)) {
			audits++;
			callsSinceCheck = 0;
			editsSinceCheck = 0;
		}
	}
	let failStreak = 0;
	for (let i = rounds.length - 1; i >= 0 && rounds[i]; i--) failStreak++;

	const last = messages[messages.length - 1];
	// Other extensions may append their own notes after the user's prompt; the model still answers the user.
	const lastSpoken = [...run].reverse().find(isTurn);
	const phase = last && isAudit(last) ? "audit" : start >= 0 && lastSpoken === undefined ? "intent" : "work";
	const lastAssistant = [...run].reverse().find((message) => message.role === "assistant");
	const plainFinal =
		lastAssistant !== undefined && lastAssistant.stopReason === "stop" && toolCalls(lastAssistant).length === 0 && lastSpoken === lastAssistant;
	const analysed = run.some((message) => message.role === "custom" && message.customType === INTENT_TYPE);
	return { phase, step, failStreak, audits, callsSinceCheck, editsSinceCheck, plainFinal, analysed };
}

/**
 * An audit is due when the model hands back work that no audit has looked at yet. An audit
 * itself runs a few checks, so after the first one only real work earns another: an edit, or
 * more calls than a verification pass makes.
 */
export function auditDue(state: RunState, maxAudits: number): boolean {
	if (!state.plainFinal || state.audits >= maxAudits) return false;
	return state.editsSinceCheck > 0 || state.callsSinceCheck >= (state.audits === 0 ? 1 : 8);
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
