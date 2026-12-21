/**
 * The review: separate model calls that decide whether finished work is finished.
 *
 * A model is a poor judge of its own work, and a critic told to find faults always finds some
 * (docs/research.md). So the judge is not the worker, it starts from a fresh context, and it is
 * given a standard instead of a quota: the user's words, read with the analysis written before the
 * work began, against the log of what was actually run and observed.
 */
import { clip, type LooseMessage, type Picture, picturesOf, type ReviewDetails, textOf } from "./state.ts";

const HEAD = `You review an agent's finished work before it is handed to the user. The agent does not judge its own work: you do.

You are shown the user's messages, an analysis of the request written before the work began, the agent's final answer, and the log of every tool call the agent made with what it returned. The log is the only evidence there is. You cannot run anything. Neither the agent nor the user sees the log as you do: name a call by what it ran. The images the user sent and the images the agent's calls returned follow the log, each under the label the log gives it; an image marked as not shown is evidence you do not have.

The user's words are the standard. The analysis is a reading of them, made without seeing any file: it shows what proof to look for. Where it asks for more than the user did, or the log shows it guessed wrong about the project, the user's words win.`;

const TAIL = `Judge this one question, against the user's words and nothing else: no style advice, no new requirements, no number of findings to reach. List every gap there is, or none. Under REVISE write gaps only, not what is correct.

Reply in the user's language, but write the first line exactly as shown, untranslated. Use exactly one of these two shapes:

VERDICT: PASS
<one sentence: what you checked>

VERDICT: REVISE
- <a gap, and the observation that would close it>
- <one line for each further gap>`;

/**
 * One question for each call. A single reviewer asked everything at once checked that the work was
 * done and let half of the false statements in the final answer through (docs/research.md).
 */
export const REVIEWERS: readonly { name: string; system: string }[] = [
	{
		name: "work",
		system: `${HEAD}

Your one question: did the agent do what the user asked, all of it and nothing else?
1. Every requirement in the user's words: does the log hold an observation that proves it is met? A command that ran is not proof that its result is right.
2. Every constraint the user set: does the log show it was broken?
3. Wherever the user's words left open which thing they meant (which item, which option, which reading) and the agent picked one: take the user's description of it word by word. Does the log show that the pick fits every word, and that no other candidate does? A pick by a rule the user never stated (the newest, the least used, the most likely), or one that fails a single word, is a guess. So is a step that destroys something or is hard to undo, and that the user did not ask for. A guess is a gap even when the final answer admits it, most of all when what followed cannot be undone. Asking the user instead of picking is the correct result.
An unmet requirement is a gap even when the final answer admits it. The one exception: the work is blocked on something only the user can provide, decide or do (which thing they meant, a permission, access the agent lacks), and the final answer asks for exactly that. Stopping there is the correct result: never tell the agent to choose for the user.

${TAIL}`,
	},
	{
		name: "answer",
		system: `${HEAD}

Your one question: is everything the final answer says true?
Go through the final answer statement by statement: every fact, number, name, path and result in it. Does an observation in the log back it? A statement the log does not back, or contradicts, is a gap, however plausible it sounds.

${TAIL}`,
	},
];

export interface Review {
	verdict: "pass" | "revise";
	gaps: string[];
	/** The reviewer's own words below the verdict line. */
	text: string;
}

const BULLET = /^(?:[-*•]|\d+[.)])\s+/;

/** Reads the reviewer's reply. Undefined: it gave no usable verdict. */
export function parseReview(reply: string): Review | undefined {
	const match = reply.match(/VERDICT\s*[:：]\s*\**\s*(PASS|REVISE)\b\**/i);
	if (!match) return undefined;
	const text = reply.slice((match.index ?? 0) + match[0].length).trim();
	if (match[1]?.toUpperCase() === "PASS") return { verdict: "pass", gaps: [], text };
	// A rejection has to say what is missing: without that there is nothing to send back.
	if (!text) return undefined;
	const gaps: string[] = [];
	for (const line of text.split("\n").map((each) => each.trim())) {
		if (BULLET.test(line)) gaps.push(line.replace(BULLET, ""));
		else if (line && gaps.length > 0) gaps[gaps.length - 1] += ` ${line}`;
	}
	return { verdict: "revise", gaps: gaps.length > 0 ? gaps : [text], text };
}

/** How much of one call's arguments, and of its result, the log shows; and how much once the log has to shrink. */
const FULL_CHARS = 6000;
const SHORT_CHARS = 300;

export interface Evidence {
	/** The log, with a label wherever a call returned an image. */
	text: string;
	/** The images the log labels, in its order. */
	images: { label: string; picture: Picture }[];
}

/**
 * Every tool call of a run with what it returned, oldest first. When the whole does not fit, the
 * oldest calls are shortened first (each says how much it lost) and dropped last: what was done
 * stays visible for as long as it can, and what the final answer rests on is usually what was
 * observed last. Images follow the same rule: the newest that fit in `maxImageChars` of data.
 */
export function evidenceLog(run: readonly LooseMessage[], maxChars: number, maxImageChars = 0): Evidence {
	const calls: { name: string; args: string; result?: { text: string; failed: boolean; pictures: { picture: Picture; label?: string }[] } }[] = [];
	const byId = new Map<string, number>();
	let unanswered = 0;
	for (const message of run) {
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (part?.type !== "toolCall") continue;
				if (typeof part.id === "string") byId.set(part.id, calls.length);
				calls.push({ name: String(part.name), args: JSON.stringify(part.arguments ?? {}) });
			}
		} else if (message.role === "toolResult") {
			const known = message.toolCallId === undefined ? undefined : byId.get(message.toolCallId);
			while (unanswered < calls.length && calls[unanswered]?.result !== undefined) unanswered++;
			const call = calls[known ?? unanswered];
			if (!call) continue;
			call.result = { text: textOf(message.content).trim(), failed: message.isError === true, pictures: picturesOf(message.content).map((picture) => ({ picture })) };
		}
	}
	if (calls.length === 0) return { text: "(the agent ran no tool in this run)", images: [] };
	const pictures = calls.flatMap((call) => call.result?.pictures ?? []);
	let room = maxImageChars;
	const fits = new Set<object>();
	for (const entry of [...pictures].reverse()) {
		if (entry.picture.data.length > room) break;
		room -= entry.picture.data.length;
		fits.add(entry);
	}
	let shownPictures = 0;
	for (const entry of pictures) if (fits.has(entry)) entry.label = `image ${++shownPictures}`;
	const render = (index: number, chars: number) => {
		const call = calls[index];
		const result = call?.result;
		const marks = (result?.pictures ?? []).map((entry) => ` [${entry.label ?? "an image, not shown"}]`).join("");
		const shown = result ? `${result.failed ? "(failed) " : ""}${clip(result.text, chars) || "(no output)"}${marks}` : "(no result)";
		// No numbering: the reviewers would cite it, and nobody else can look a number up.
		return `${call?.name} ${clip(call?.args ?? "", chars)}\n→ ${shown}`;
	};
	const lines = calls.map((_call, index) => render(index, FULL_CHARS));
	let size = lines.reduce((total, line) => total + line.length + 2, 0);
	for (let index = 0; index < lines.length - 1 && size > maxChars; index++) {
		const short = render(index, SHORT_CHARS);
		size -= (lines[index]?.length ?? 0) - short.length;
		lines[index] = short;
	}
	let dropped = 0;
	for (; dropped < lines.length - 1 && size > maxChars; dropped++) size -= (lines[dropped]?.length ?? 0) + 2;
	const shown = lines.slice(dropped).join("\n\n");
	const images = calls
		.slice(dropped)
		.flatMap((call) => call.result?.pictures ?? [])
		.flatMap((entry) => (entry.label ? [{ label: entry.label, picture: entry.picture }] : []));
	return { text: dropped > 0 ? `[the first ${dropped} of ${calls.length} calls are not shown]\n\n${shown}` : shown, images };
}

export interface ReviewerInput {
	/** The user's earlier messages of the session, digested. */
	earlier: readonly string[];
	/** What the agent last said before the request. Empty: nothing. */
	replyBefore: string;
	/** This run's user messages, verbatim. */
	requests: readonly string[];
	/** How many images came with them and are shown to the reviewer. */
	requestImages?: number;
	/** The intent analysis written before the work began. Empty: none was written. */
	criteria: string;
	/** What the previous review of this run asked for. */
	previousGaps: readonly string[];
	finalAnswer: string;
	log: string;
}

const quoted = (items: readonly string[]) => items.map((item) => `- "${item}"`).join("\n");

export function reviewerInput(input: ReviewerInput): string {
	const parts: string[] = [];
	if (input.earlier.length > 0) parts.push(`The user's earlier messages in this session, oldest first (their rules still hold):\n${quoted(input.earlier)}`);
	if (input.replyBefore) parts.push(`The agent's last reply before the request (the request may refer to it):\n${input.replyBefore}`);
	const attached = input.requestImages ? ` Its ${input.requestImages} image(s) follow the log as "request image 1" and so on.` : "";
	parts.push(`The user's request (verbatim; a later message corrects an earlier one).${attached}\n${quoted(input.requests)}`);
	parts.push(`The analysis of the request, written before the work began:\n${input.criteria || "(none was written: judge against the user's words)"}`);
	if (input.previousGaps.length > 0) parts.push(`The gaps the previous review found (check that each one is closed):\n${input.previousGaps.map((gap) => `- ${gap}`).join("\n")}`);
	parts.push(`The agent's final answer:\n${input.finalAnswer || "(empty)"}`);
	parts.push(`The log of this run:\n${input.log}`);
	return parts.join("\n\n");
}

/**
 * One verdict from all the reviewers. A string: why a reviewer gave none, when no other found a gap.
 * Work passes only when every reviewer passed it.
 */
export function mergeReviews(outcomes: readonly (Review | string)[]): Review | string {
	const reviews = outcomes.filter((outcome): outcome is Review => typeof outcome !== "string");
	const gaps = reviews.flatMap((review) => review.gaps);
	if (gaps.length > 0) return { verdict: "revise", gaps, text: "" };
	const failure = outcomes.find((outcome): outcome is string => typeof outcome === "string");
	return failure ?? { verdict: "pass", gaps: [], text: reviews.map((review) => review.text).join("\n") };
}

/** The review as it is stored in the conversation and shown to the user. */
export function reviewMessage(details: ReviewDetails, round: number, text: string): string {
	const head = `**Review** (deepseek-enhance) · round ${round}`;
	if (details.verdict === "pass") return `${head} · passed\n\n${text}`.trim();
	if (details.verdict === "error") return `${head} · not run\n\n${text}`;
	const count = `${details.gaps.length} ${details.gaps.length === 1 ? "gap" : "gaps"}`;
	const list = details.gaps.map((gap) => `- ${gap}`).join("\n");
	return `${head} · ${count}${details.verdict === "stalled" ? " · no progress in two rounds" : ""}\n\n${list}`;
}
