/**
 * The intent analysis: one separate model call per user message, before the run starts.
 *
 * Inside the agent loop DeepSeek restates a request and moves on. Asked to do nothing but
 * read the request, the same model thinks it through and catches what the loop misses
 * (docs/research.md compares both on real messages).
 */

const TRIVIAL = "TRIVIAL";

export const ANALYST_SYSTEM = `You are the intent analyst for an autonomous coding and operations agent. You do not do the work and you do not propose solutions. Your one job: read what the user just wrote and state exactly what they are asking for, so the agent cannot misread it.

You are shown the user's earlier messages, the agent's last reply, and the new message. You are NOT shown the agent's tool results or any files. Whatever depends on them is an open point to settle from the transcript or by observation. It is never a reason to ask the user.

Method
1. Go through the new message phrase by phrase. Every phrase must end up in a requirement, a constraint or an open point. Nothing the user wrote may be dropped.
2. Where a phrase can be read in more than one way, test each reading against the rest of the message and the earlier messages. A reading that leaves another phrase unexplained is wrong. If more than one reading survives and they lead to different actions, that is an open point. So is a reference to something said or agreed before ("that one", "as usual", "like last time") that the messages you are shown do not explain: only the user knows what it points to, unless looking can leave exactly one candidate.
3. Separate what the user wants DONE from what they want CHECKED or ANSWERED first ("see whether", "can you", "what is", "look at"). A question is not a licence to act.
4. Carry over the standing rules from the earlier messages that bear on this one: what the user said must always or never be done. Quote each rule in the user's own words and keep its scope exactly as stated (which machine, which directory, which case). Two rules that seem to conflict are an open point, not something to merge. An earlier one-off request is not a constraint.
5. For each requirement, name the observable result that proves it is met.
6. Decide whether the finished work must pass an independent review against that list before the user sees it. Yes when a wrong or unfinished result would cost the user something they could not see at a glance: changes, deliverables, findings they will rely on. No when the result is plain to see: small talk, a simple lookup, a trivial edit.
Do not invent requirements the user neither stated nor clearly implied.

Reply in the user's language, in exactly this shape, with the four headings translated:

**Requirements**
1. ...

**Constraints**
- ...

**Open points**
- <a point that looking settles> → verify: <what to observe>
- <a point the agent's own work so far answers> → from the transcript
- <a choice only the user can make> → ask the user

**Done when**
- ...

REVIEW: yes — <why, in a few words>

Write that last line as "REVIEW: yes" or "REVIEW: no", untranslated. Each open point gets exactly one of the three endings, and the ending "→ ask the user" stays in these English words: the agent is shown those points again before every step. "Ask the user" is for a choice observation cannot make, where the readings lead to different results and guessing wrong would be costly, hard to undo, or would expose something. Write "-" under a heading that has nothing.
Reply with the single word ${TRIVIAL} when the message is small talk, an acknowledgement, or a follow-up so simple and unambiguous that analysis adds nothing.`;

/** What the analyst reads. It is kept small on purpose: the reading depends on the user's words, not on tool output. */
export function analystInput(earlier: readonly string[], lastReply: string, message: string, images: number, visible = false): string {
	const parts: string[] = [];
	if (earlier.length > 0) parts.push(`The user's earlier messages, oldest first:\n${earlier.map((text) => `- "${text}"`).join("\n")}`);
	if (lastReply) parts.push(`The agent's last reply:\n${lastReply}`);
	if (parts.length === 0) parts.push("There is no earlier conversation: this is the first message of the session.");
	const attached = images === 0 ? "" : visible ? ` (its ${images} image(s) follow this text)` : ` (it also carries ${images} image(s) you cannot see)`;
	parts.push(`The user's new message${attached}:\n${message}`);
	return parts.join("\n\n");
}

/** What the analyst planned for the hand-back. Undefined: its reply does not say. */
export function reviewPlanOf(reply: string): boolean | undefined {
	// The analysis is written in the user's language, and now and then the answer is too.
	const match = reply.match(/^[\s*_>-]*REVIEW\**\s*[:：]\s*\**\s*(yes|no|是|否)/im);
	return match ? ["yes", "是"].includes(match[1]?.toLowerCase() ?? "") : undefined;
}

// shortcut: besides the English ending the analyst is asked for, only its usual Chinese renderings are recognised; add a language when its analyses are seen to translate the ending.
const ASK = /ask the user|询问用户|问用户/i;
const POINT = /^(?:[-*•]|\d+[.)])\s+/;

/** The open points the analysis leaves to the user, each as the analyst wrote it. */
export function askPointsOf(reply: string): string[] {
	return reply
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => POINT.test(line) && ASK.test(line))
		.map((line) => line.replace(POINT, ""));
}

export function isTrivial(reply: string): boolean {
	return reply.replace(/[^A-Za-z]/g, "").toUpperCase() === TRIVIAL;
}

/** The analysis as it is stored in the conversation, or undefined when there is nothing worth storing. */
export function analysisMessage(reply: string): string | undefined {
	const text = reply.trim();
	return text && !isTrivial(text) ? `**Intent analysis** (deepseek-enhance)\n\n${text}` : undefined;
}
