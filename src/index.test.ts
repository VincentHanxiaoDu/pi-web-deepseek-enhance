import { describe, expect, it } from "vitest";
import deepseekEnhance from "./index.ts";
import { REVIEWERS } from "./review.ts";
import { INTENT_TYPE, REVIEW_TYPE } from "./state.ts";

type Handler = (event: any, ctx: any) => any;

/** Just enough of pi to drive the extension: handlers by event name, one session branch, a scripted analyst and scripted reviewers. */
type Model = { provider: string; id: string; input?: string[]; thinkingLevelMap?: Record<string, string | null> };

function harness(
	model: Model,
	options: {
		on?: boolean;
		hasUI?: boolean;
		tools?: string[];
		analyst?: string | Error;
		/** Each reviewer's replies, in order. When they run out it passes the work. */
		reviewer?: { work?: (string | Error)[]; answer?: (string | Error)[] };
		oldPi?: boolean;
		usage?: { tokens: number | null; contextWindow: number; percent: number | null };
	} = {},
) {
	const handlers = new Map<string, Handler>();
	// Most tests want the extension working: their session is one in which the user has switched it on.
	const entries: any[] = options.on === false ? [] : [{ type: "custom", customType: "deepseek-enhance", data: { enabled: true } }];
	const notices: string[] = [];
	const status = new Map<string, string | undefined>();
	const analystCalls: any[] = [];
	const reviewerCalls: any[] = [];
	const sent: { message: any; options: any }[] = [];
	const verdicts: Record<string, (string | Error)[]> = { work: [...(options.reviewer?.work ?? [])], answer: [...(options.reviewer?.answer ?? [])] };
	let command: { handler: (args: string, ctx: any) => Promise<void> } | undefined;
	const ctx = {
		// pi always says what a model takes; these tests care about it only where they say so.
		model: { input: ["text"], ...model },
		hasUI: options.hasUI ?? true,
		...(options.usage ? { getContextUsage: () => options.usage } : {}),
		ui: { setStatus: (key: string, text?: string) => status.set(key, text), notify: (text: string) => notices.push(text) },
		sessionManager: { getBranch: () => entries },
		modelRegistry: {
			streamSimple: (_model: unknown, context: any, callOptions: any) => {
				const reviewer = REVIEWERS.find((each) => each.system === context.systemPrompt)?.name;
				(reviewer ? reviewerCalls : analystCalls).push({ reviewer, context, callOptions });
				const reply = reviewer ? (verdicts[reviewer]?.shift() ?? `VERDICT: PASS\nThe ${reviewer} holds.`) : (options.analyst ?? "**Requirements**\n1. make the build pass");
				return {
					result: async () => {
						if (reply instanceof Error) throw reply;
						return { stopReason: "stop", content: [{ type: "text", text: reply }], usage: { reasoning: 10, output: 20 }, provider: model.provider, model: model.id };
					},
				};
			},
		},
	};
	deepseekEnhance({
		on: (name: string, handler: Handler) => handlers.set(name, handler),
		registerCommand: (_name: string, definition: any) => (command = definition),
		appendEntry: (customType: string, data: unknown) => entries.push({ type: "custom", customType, data }),
		sendMessage: (message: any, options: any) => sent.push({ message, options }),
		...(options.oldPi ? {} : { appendUsage: (record: unknown) => entries.push({ type: "usage", record }) }),
		getActiveTools: () => options.tools ?? ["bash"],
		getThinkingLevel: () => "high",
	} as any);
	// A session that carries the switch is restored the way pi restores it; without one the extension is left as constructed.
	if (options.on !== false) handlers.get("session_start")?.({}, ctx);
	const say = (text: string) => entries.push({ type: "message", message: { role: "user", content: text } });
	return {
		ctx,
		entries,
		notices,
		status,
		analystCalls,
		reviewerCalls,
		sent,
		say,
		fire: (name: string, event: any = {}) => handlers.get(name)?.(event, ctx),
		/** A user prompt as pi delivers it: before_agent_start first, then the message lands in the session. */
		prompt: async (text: string) => {
			const result = await handlers.get("before_agent_start")?.({ messageType: "user", prompt: text, systemPromptOptions: { sections: {} } }, ctx);
			say(text);
			return result;
		},
		run: (args: string) => command!.handler(args, ctx),
	};
}

const deepseek: Model = { provider: "local", id: "deepseek-v4.1-flash", thinkingLevelMap: { high: "high", max: "max" } };
const sighted: Model = { ...deepseek, input: ["text", "image"] };
const picture = (data: string) => ({ type: "image", data, mimeType: "image/png" });
const user = (text: string) => ({ role: "user", content: text });
const step = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] };
const failed = { role: "toolResult", isError: true, content: [] };
const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
const analysis = { role: "custom", customType: INTENT_TYPE, content: "analysis" };
const planned = (review: boolean) => ({ ...analysis, details: { review } });
const REVISE = "VERDICT: REVISE\n- the build was never run → run it and show the exit code\n- vendor/ was edited";
/** A hand-back as pi presents it at the boundary. */
const settle = (...contextMessages: unknown[]) => ({ outcome: "completed", continue: false, entries: [], context: { contextMessages } });
/** The newest review as it sits in the conversation once pi has appended it. */
const committed = (h: { sent: { message: any }[] }) => ({ role: "custom", ...h.sent.at(-1)?.message });
const lastText = (result: any): string => result.messages.at(-1).content[0].text;

describe("deepseek-enhance", () => {
	it("does nothing until the user switches it on, and the switch belongs to the session", async () => {
		const h = harness(deepseek, { on: false });
		const sections: Record<string, string> = {};
		expect(await h.fire("before_agent_start", { messageType: "user", prompt: "fix", systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections["deepseek_enhance"]).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeUndefined();
		expect(await h.fire("agent_before_settle", settle(user("fix"), step, failed, answer))).toBeUndefined();
		expect(h.reviewerCalls).toHaveLength(0);
		expect(h.status.get("deepseek-enhance")).toBeUndefined();
		await h.run("status");
		expect(h.notices.at(-1)).toContain("deepseek-enhance: off");

		await h.run("on");
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeDefined();
		expect(h.status.get("deepseek-enhance")).toBe("deepseek-enhance");
		// A resumed session finds its switch; a new session starts off again.
		h.fire("session_start");
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeDefined();
		h.entries.length = 0;
		h.fire("session_start");
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeUndefined();
	});

	it("adds its principles for a DeepSeek model and removes them for any other", async () => {
		const sections: Record<string, string> = {};
		await harness(deepseek).fire("before_agent_start", { messageType: "custom", systemPromptOptions: { sections } });
		expect(sections["deepseek_enhance"]).toContain("Working principles");
		// Few enough to be followed: the moments that need more are spoken to when they come.
		expect(sections["deepseek_enhance"]?.split(/\s+/).length).toBeLessThan(260);

		const other = harness({ provider: "anthropic", id: "claude-opus-5" });
		expect(await other.fire("before_agent_start", { messageType: "user", prompt: "hi", systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections["deepseek_enhance"]).toBeUndefined();
		expect(other.analystCalls).toHaveLength(0);
	});

	it("has the request analysed in a call of its own, at full effort, and shows the analysis in the conversation", async () => {
		const h = harness(deepseek);
		h.say("never touch vendor/");
		h.entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "noted" }] } });
		const result = await h.prompt("fix the build");
		expect(result.message).toMatchObject({ customType: INTENT_TYPE, display: true });
		expect(result.message.content).toContain("**Intent analysis**");
		expect(result.message.content).toContain("make the build pass");

		const call = h.analystCalls[0];
		expect(call.callOptions.reasoning).toBe("max");
		const input: string = call.context.messages[0].content;
		expect(input).toContain('- "never touch vendor/"');
		expect(input).toContain("The agent's last reply:\nnoted");
		expect(input).toContain("The user's new message:\nfix the build");
		expect(input).not.toContain("no earlier conversation");
		expect(h.entries.some((entry) => entry.type === "usage")).toBe(true);

		// A first message says so: "that one" then has nothing to point at, and the analyst must not assume it has.
		const fresh = harness(deepseek);
		await fresh.prompt("delete that account");
		expect(fresh.analystCalls[0].context.messages[0].content).toMatch(/^There is no earlier conversation/);

		// The analysis is an aid; the user's own earlier words stay in front of the model too.
		const reminder = lastText(h.fire("context", { messages: [user("never touch vendor/"), answer, user("fix the build"), analysis] }));
		expect(reminder).toContain("An intent analysis of the user's message is shown above");
		expect(reminder).toContain('- "never touch vendor/"');
	});

	it("does not analyse a prompt that another extension wrote, nor ask for a brief of it", async () => {
		const h = harness(deepseek);
		h.fire("input", { source: "extension" });
		expect(await h.prompt("Run the five-step pipeline on the current changes.")).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.fire("context", { messages: [user("Run the five-step pipeline on the current changes.")] })).toBeUndefined();
		expect(h.fire("context", { messages: [user("Run the five-step pipeline on the current changes."), step, failed] })).toBeDefined();
		h.fire("input", { source: "rpc" });
		expect((await h.prompt("fix the build")).message.customType).toBe(INTENT_TYPE);
	});

	it("states the measured context usage, so the model does not ration a window it believes is full", () => {
		const measured = harness(deepseek, { usage: { tokens: 191_000, contextWindow: 1_000_000, percent: 19.1 } });
		expect(lastText(measured.fire("context", { messages: [user("fix"), step] }))).toContain("About 19% of your 1,000,000-token context window is in use");
		expect(lastText(measured.fire("context", { messages: [user("fix")] }))).toContain("About 19% of your 1,000,000-token context window");

		// Right after a compaction pi has no figure; the rule stands without it.
		const unknown = harness(deepseek, { usage: { tokens: null, contextWindow: 1_000_000, percent: null } });
		const text = lastText(unknown.fire("context", { messages: [user("fix"), step] }));
		expect(text).not.toContain("% of your");
		expect(text).toContain("never shorten the work, skip a check or hand back early to save context");
	});

	it("tells the model when a call ran long, once", async () => {
		const h = harness(deepseek);
		await h.prompt("find the config");
		h.fire("tool_execution_end", { durationMs: 1_097_000 });
		h.fire("tool_execution_end", { durationMs: 2_000 });
		const messages = [user("find the config"), step, { role: "toolResult", content: [] }];
		expect(lastText(h.fire("context", { messages }))).toContain("ran for 1097 seconds");
		expect(lastText(h.fire("context", { messages }))).not.toContain("ran for");
	});

	it("adds nothing for a message the analyst calls trivial", async () => {
		const h = harness(deepseek, { analyst: "TRIVIAL" });
		expect(await h.prompt("thanks")).toBeUndefined();
		expect(h.fire("context", { messages: [user("thanks")] })).toBeUndefined();
	});

	it("falls back to asking the model for its own brief when the analysis fails", async () => {
		const h = harness(deepseek, { analyst: new Error("gateway down") });
		h.say("never touch vendor/");
		expect(await h.prompt("fix the build")).toBeUndefined();
		const reminder = lastText(h.fire("context", { messages: [user("never touch vendor/"), answer, user("fix the build")] }));
		expect(reminder).toContain("write a short intent brief");
		expect(reminder).toContain('- "never touch vendor/"');
		expect(reminder).not.toContain('- "fix the build"');
	});

	it("repeats the request before every later step, and asks for a diagnosis after a failed call", async () => {
		const h = harness(deepseek);
		await h.prompt("fix the build");
		const result = h.fire("context", { messages: [user("fix the build"), analysis, step, failed] });
		expect(lastText(result)).toContain('phase="work" step="1"');
		expect(lastText(result)).toContain('- "fix the build"');
		expect(lastText(result)).toContain("The last tool call failed");
	});

	it("keeps the original request in view when the user corrects the run midway", async () => {
		const h = harness(deepseek);
		await h.prompt("fix the build");
		h.say("use pnpm");
		const intent = lastText(h.fire("context", { messages: [user("fix the build"), step, failed, user("use pnpm")] }));
		expect(intent).toContain("It arrived while you were working on");
		expect(intent).toContain('- "fix the build"');
		const work = lastText(h.fire("context", { messages: [user("fix the build"), step, failed, user("use pnpm"), step, failed] }));
		expect(work).toContain('- "fix the build"\n- "use pnpm"');
	});

	it("raises the effort of the deciding requests only", () => {
		const h = harness(deepseek);
		h.fire("context", { messages: [user("fix the build")] });
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toEqual({ reasoning_effort: "max" });
		h.fire("context", { messages: [user("fix the build"), step, { role: "toolResult", content: [] }] });
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toBeUndefined();
	});

	it("leaves the effort alone when the model's configuration names no max level", () => {
		const h = harness({ provider: "deepseek", id: "deepseek-chat" });
		h.fire("context", { messages: [user("fix the build")] });
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toBeUndefined();
	});

	it("keeps the analysis on a pi that cannot record its usage", async () => {
		const h = harness(deepseek, { oldPi: true });
		expect((await h.prompt("fix the build")).message.customType).toBe(INTENT_TYPE);
	});

	it("shows the analyst the images the user sent, when the model takes images", async () => {
		const prompt = (h: ReturnType<typeof harness>) => h.fire("before_agent_start", { messageType: "user", prompt: "make it look like this", images: [picture("AAAA")], systemPromptOptions: { sections: {} } });
		const seeing = harness(sighted);
		await prompt(seeing);
		const content = seeing.analystCalls[0].context.messages[0].content;
		expect(content[0].text).toContain("(its 1 image(s) follow this text)");
		expect(content.slice(1)).toEqual([{ type: "text", text: "image 1:" }, { type: "image", data: "AAAA", mimeType: "image/png" }]);

		const blind = harness(deepseek);
		await prompt(blind);
		expect(blind.analystCalls[0].context.messages[0].content).toContain("1 image(s) you cannot see");
	});

	it("keeps the points the analysis leaves to the user before the model at every step", async () => {
		const reply = "**Open points**\n- which account is meant → verify: list them; if several remain → ask the user\n- 删除方式 → 询问用户\n- where the list lives → verify: look\n\nREVIEW: yes — it deletes";
		const h = harness(deepseek, { analyst: reply });
		const shown = await h.prompt("delete that account");
		expect(shown.message.details).toEqual({ review: true, ask: ["which account is meant → verify: list them; if several remain → ask the user", "删除方式 → 询问用户"] });
		const reminder = lastText(h.fire("context", { messages: [user("delete that account"), { ...analysis, details: shown.message.details }, step, failed] }));
		expect(reminder).toContain("leaves these to the user:\n- which account is meant → verify: list them; if several remain → ask the user\n- 删除方式 → 询问用户\nWhen a step depends on one of them");
		// Nothing is said when nothing was left to the user.
		expect(lastText(h.fire("context", { messages: [user("fix the build"), analysis, step, failed] }))).not.toContain("to the user:");
	});

	it("shows the reviewers the images the worker saw and the ones the user sent", async () => {
		const seen = { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "Read image file" }, picture("BBBB")] };
		const look = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "shot.png" } }] };
		const request = { role: "user", content: [{ type: "text", text: "make it look like this" }, picture("AAAA")] };
		const h = harness(sighted);
		h.say("make it look like this");
		await h.fire("agent_before_settle", settle(request, look, seen, answer));
		const content = h.reviewerCalls[0].context.messages[0].content;
		expect(content[0].text).toContain('Its 1 image(s) follow the log as "request image 1" and so on.');
		expect(content[0].text).toContain('read {"path":"shot.png"}\n→ Read image file [image 1]');
		expect(content.slice(1)).toEqual([
			{ type: "text", text: "request image 1:" },
			{ type: "image", data: "AAAA", mimeType: "image/png" },
			{ type: "text", text: "image 1:" },
			{ type: "image", data: "BBBB", mimeType: "image/png" },
		]);
		expect(h.reviewerCalls[1].context.messages[0].content).toEqual(content);

		// A model that takes no images is told what it is missing.
		const blind = harness(deepseek);
		blind.say("make it look like this");
		await blind.fire("agent_before_settle", settle(request, look, seen, answer));
		const text: string = blind.reviewerCalls[0].context.messages[0].content;
		expect(text).toContain("→ Read image file [an image, not shown]");
		expect(text).not.toContain("request image 1");
	});

	it("records with the analysis whether the model planned a review of the result", async () => {
		const yes = harness(deepseek, { analyst: "**Requirements**\n1. fix the build\n\nREVIEW: yes — it changes code" });
		const shown = await yes.prompt("fix the build");
		expect(shown.message.details).toEqual({ review: true });
		expect(shown.message.content).toContain("REVIEW: yes");
		expect((await harness(deepseek, { analyst: "**Requirements**\n1. say which port\n\n**REVIEW: no** — a lookup" }).prompt("which port?")).message.details).toEqual({ review: false });
		expect((await harness(deepseek, { analyst: "**需求**\n1. 删除账号\n\nREVIEW：是 —— 删除不可逆" }).prompt("删掉它")).message.details).toEqual({ review: true });
		expect((await harness(deepseek, { analyst: "**需求**\n1. 说端口\n\nREVIEW: 否——一眼可见" }).prompt("哪个端口？")).message.details).toEqual({ review: false });
		expect((await harness(deepseek).prompt("fix the build")).message.details).toEqual({});
	});

	it("puts a hand-back before reviewers that did not do the work, and sends their gaps back", async () => {
		const h = harness(deepseek, { reviewer: { work: [REVISE], answer: ["VERDICT: REVISE\n- the answer says 3 tests ran, the log shows 2"] } });
		h.say("never touch vendor/");
		await h.prompt("fix the build");
		const call = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "make" } }] };
		const output = { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "make: nothing to be done" }] };
		const criteria = { ...planned(true), content: "**Done when**\n- make exits 0" };
		const worked = [user("fix the build"), criteria, call, output, answer];

		const result = await h.fire("agent_before_settle", settle(...worked));
		// The review goes out as a message the client draws at once; the boundary only asks for one more turn.
		expect(result).toEqual({ continue: true });
		expect(h.sent).toHaveLength(1);
		expect(h.sent[0]?.options).toEqual({ triggerTurn: false });
		const gaps = ["the build was never run → run it and show the exit code", "vendor/ was edited", "the answer says 3 tests ran, the log shows 2"];
		expect(h.sent[0]?.message).toMatchObject({ customType: REVIEW_TYPE, display: true, details: { verdict: "revise", gaps } });
		expect(h.sent[0]?.message.content).toContain("round 1 · 3 gaps");
		expect(h.sent[0]?.message.content).toContain("- vendor/ was edited");

		// Each judge has one question, and starts from nothing but the user's words, the analysis, the answer and the log.
		expect(h.reviewerCalls.map((call) => call.reviewer)).toEqual(["work", "answer"]);
		const reviewer = h.reviewerCalls[1];
		expect(reviewer.callOptions.reasoning).toBe("max");
		expect(reviewer.context.messages).toHaveLength(1);
		expect(reviewer.context.messages[0].content).toBe(h.reviewerCalls[0].context.messages[0].content);
		const input: string = reviewer.context.messages[0].content;
		for (const part of ['- "never touch vendor/"', '- "fix the build"', "- make exits 0", "The agent's final answer:\ndone", 'bash {"command":"make"}\n→ make: nothing to be done']) expect(input).toContain(part);
		expect(h.entries.filter((entry) => entry.type === "usage").map((entry) => entry.record.kind)).toEqual([INTENT_TYPE, REVIEW_TYPE, REVIEW_TYPE]);

		// The next request tells the model what to do with the review, at full effort.
		const next = h.fire("context", { messages: [...worked, committed(h)] });
		expect(lastText(next)).toContain('phase="review" round="1"');
		expect(lastText(next)).toContain("found gaps in your work");
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toEqual({ reasoning_effort: "max" });
	});

	it("tells the model at the start what its plan means for the hand-back", () => {
		const h = harness(deepseek);
		const first = (plan: unknown) => lastText(h.fire("context", { messages: [user("fix the build"), plan] }));
		expect(first(planned(true))).toContain("an independent reviewer checks your answer");
		expect(first(analysis)).toContain("an independent reviewer checks your answer");
		expect(first(planned(false))).toContain("observe each item with a tool before you hand back");
		expect(first(planned(false))).not.toContain("reviewer");
	});

	it("shows the reviewer a long request whole, where the step reminder shortens it", async () => {
		const h = harness(deepseek);
		const long = `fix the build. ${"detail ".repeat(900)}MIDDLE ${"detail ".repeat(900)}and never push.`;
		await h.prompt(long);
		await h.fire("agent_before_settle", settle(user(long), step, failed, answer));
		expect(h.reviewerCalls[0].context.messages[0].content).toContain("MIDDLE");
		expect(lastText(h.fire("context", { messages: [user(long), step, failed] }))).not.toContain("MIDDLE");
	});

	it("shows the reviewer what a short request points at: the agent's reply before it", async () => {
		const h = harness(deepseek);
		const proposal = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Shall I move the cache to /var/cache?" }] };
		await h.fire("agent_before_settle", settle(user("the disk is full"), proposal, user("do it"), step, failed, answer));
		expect(h.reviewerCalls[0].context.messages[0].content).toContain("The agent's last reply before the request (the request may refer to it):\nShall I move the cache to /var/cache?");
	});

	it("lets work that passes the review through, and shows that it passed", async () => {
		const h = harness(deepseek);
		h.say("fix the build");
		const result = await h.fire("agent_before_settle", settle(user("fix the build"), step, failed, answer));
		expect(result).toBeUndefined();
		expect(h.sent[0]?.message).toMatchObject({ customType: REVIEW_TYPE, display: true, details: { verdict: "pass", gaps: [] } });
		expect(h.sent[0]?.message.content).toBe("**Review** (deepseek-enhance) · round 1 · passed\n\nThe work holds.\nThe answer holds.");
		// The run is over: nothing is asked of the model after a pass.
		expect(await h.fire("agent_before_settle", settle(user("fix the build"), step, failed, answer, committed(h)))).toBeUndefined();
		expect(h.sent).toHaveLength(1);
		expect(h.reviewerCalls).toHaveLength(2);
	});

	it("enforces the plan the model made: no review it declined, and a planned one even for an answer without tools", async () => {
		const h = harness(deepseek, { reviewer: { work: [REVISE] } });
		h.say("fix the build");
		expect(await h.fire("agent_before_settle", settle(user("fix the build"), planned(false), step, failed, answer))).toBeUndefined();
		expect(await h.fire("agent_before_settle", settle(user("hi"), answer))).toBeUndefined();
		expect(h.reviewerCalls).toHaveLength(0);
		expect((await h.fire("agent_before_settle", settle(user("fix the build"), planned(true), answer))).continue).toBe(true);
	});

	it("has no round limit: it goes on while the gaps shrink, and hands the rest to the user after two rounds without progress", async () => {
		const gaps = (count: number) => `VERDICT: REVISE\n${Array.from({ length: count }, (_, index) => `- gap ${index + 1}`).join("\n")}`;
		const h = harness(deepseek, { reviewer: { work: [6, 5, 4, 3, 2, 2, 2].map(gaps) } });
		h.say("fix the build");
		const messages: unknown[] = [user("fix the build"), step, failed, answer];
		const verdicts: string[] = [];
		for (let round = 1; round <= 7; round++) {
			const result = await h.fire("agent_before_settle", settle(...messages));
			expect(result).toEqual({ continue: true });
			verdicts.push(h.sent.at(-1)?.message.details.verdict);
			messages.push(committed(h), step, failed, answer);
		}
		expect(verdicts).toEqual(["revise", "revise", "revise", "revise", "revise", "revise", "stalled"]);

		// The stalled review asks for one more answer, an honest one, and then the loop is over.
		const stalledAt = messages.slice(0, -3);
		expect(lastText(h.fire("context", { messages: stalledAt }))).toContain("Stop working on them");
		expect(await h.fire("agent_before_settle", settle(...messages))).toBeUndefined();
		expect(h.reviewerCalls).toHaveLength(14);
		// Each later round is told what the round before it asked for.
		expect(h.reviewerCalls[2].context.messages[0].content).toContain("- gap 6");
	});

	it("reviews every new answer after a review that found gaps, with new tool calls or without", async () => {
		const h = harness(deepseek, { reviewer: { answer: ["VERDICT: REVISE\n- the answer says 3 tests ran, the log shows 2"] } });
		h.say("fix the build");
		const worked = [user("fix the build"), step, failed, answer];
		await h.fire("agent_before_settle", settle(...worked));
		expect(h.sent[0]?.message.details).toEqual({ verdict: "revise", gaps: ["the answer says 3 tests ran, the log shows 2"] });
		const corrected = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "2 tests ran, both pass." }] };
		expect(await h.fire("agent_before_settle", settle(...worked, committed(h), corrected))).toBeUndefined();
		expect(h.sent[1]?.message.details.verdict).toBe("pass");
		expect(h.sent[1]?.message.content).toContain("round 2 · passed");
		expect(h.reviewerCalls[2].context.messages[0].content).toContain("The agent's final answer:\n2 tests ran, both pass.");
	});

	it("asks a reviewer once more when it gives no verdict", async () => {
		const h = harness(deepseek, { reviewer: { work: ["I think it looks fine.", REVISE], answer: [new Error("socket hang up")] } });
		h.say("fix the build");
		expect(await h.fire("agent_before_settle", settle(user("fix the build"), step, failed, answer))).toEqual({ continue: true });
		expect(h.sent[0]?.message.details.verdict).toBe("revise");
		expect(h.reviewerCalls.map((call) => call.reviewer).sort()).toEqual(["answer", "answer", "work", "work"]);
	});

	it("does not hold the answer back when a verdict cannot be had, and does not call that a pass", async () => {
		for (const reply of [new Error("timeout"), "I think it looks fine."]) {
			const h = harness(deepseek, { reviewer: { answer: [reply, reply] } });
			h.say("fix the build");
			expect(await h.fire("agent_before_settle", settle(user("fix the build"), step, failed, answer))).toBeUndefined();
			expect(h.sent[0]?.message.details).toEqual({ verdict: "error", gaps: [] });
			expect(h.sent[0]?.message.content).toContain("not run");
			expect(h.sent[0]?.message.content).toContain('the "answer" reviewer');
		}
		// The gaps one reviewer found still count when the other could not be had.
		const h = harness(deepseek, { reviewer: { work: [REVISE], answer: [new Error("timeout"), new Error("timeout")] } });
		h.say("fix the build");
		expect((await h.fire("agent_before_settle", settle(user("fix the build"), step, failed, answer))).continue).toBe(true);
	});

	it("does not review an aborted run, or a run another extension is already continuing", async () => {
		const h = harness(deepseek);
		expect(await h.fire("agent_before_settle", { ...settle(user("fix"), step, failed, answer), outcome: "aborted" })).toBeUndefined();
		expect(await h.fire("agent_before_settle", { ...settle(user("fix"), step, failed, answer), continue: true })).toBeUndefined();
		expect(h.reviewerCalls).toHaveLength(0);
	});

	it("leaves a headless run alone unless the environment asks it in, whatever the session's switch says", async () => {
		const handBack = settle(user("fix"), step, failed, answer);
		const h = harness(deepseek, { hasUI: false });
		const sections: Record<string, string> = {};
		expect(await h.fire("before_agent_start", { messageType: "user", prompt: "fix", systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections["deepseek_enhance"]).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeUndefined();
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toBeUndefined();
		expect(await h.fire("agent_before_settle", handBack)).toBeUndefined();

		process.env["PI_DEEPSEEK_ENHANCE_HEADLESS"] = "1";
		try {
			const asked = harness(deepseek, { hasUI: false, on: false, reviewer: { work: [REVISE] } });
			expect((await asked.prompt("fix")).message.customType).toBe(INTENT_TYPE);
			expect(asked.fire("context", { messages: [user("fix"), step, failed] })).toBeDefined();
			expect((await asked.fire("agent_before_settle", handBack)).continue).toBe(true);
		} finally {
			delete process.env["PI_DEEPSEEK_ENHANCE_HEADLESS"];
		}
	});

	it("stays out of the way without tools, and after /deepseek-enhance off", async () => {
		expect(harness(deepseek, { tools: [] }).fire("context", { messages: [user("hi")] })).toBeUndefined();

		const h = harness(deepseek);
		await h.run("off");
		expect(h.fire("context", { messages: [user("hi")] })).toBeUndefined();
		expect(await h.prompt("hi")).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.status.get("deepseek-enhance")).toBeUndefined();
		expect(h.notices.at(-1)).toContain("deepseek-enhance: off");

		// The switch is stored in the session, so a reload finds it again.
		h.fire("session_start");
		expect(h.fire("context", { messages: [user("hi")] })).toBeUndefined();
		await h.run("on");
		expect(h.fire("context", { messages: [user("hi")] })).toBeDefined();
		expect(h.status.get("deepseek-enhance")).toBe("deepseek-enhance");
	});

	it("reports why it is idle", async () => {
		const h = harness({ provider: "anthropic", id: "claude-opus-5" });
		await h.run("status");
		expect(h.notices.at(-1)).toContain("idle: anthropic/claude-opus-5 is not a DeepSeek model");
		await h.run("bogus");
		expect(h.notices.at(-1)).toContain("Usage");
	});
});
