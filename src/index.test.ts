import { describe, expect, it } from "vitest";
import deepseekEnhance from "./index.ts";
import { AUDIT_TYPE, INTENT_TYPE } from "./state.ts";

type Handler = (event: any, ctx: any) => any;

/** Just enough of pi to drive the extension: handlers by event name, one session branch, one scripted analyst. */
type Model = { provider: string; id: string; thinkingLevelMap?: Record<string, string | null> };

function harness(
	model: Model,
	options: { on?: boolean; hasUI?: boolean; tools?: string[]; analyst?: string | Error; oldPi?: boolean; usage?: { tokens: number | null; contextWindow: number; percent: number | null } } = {},
) {
	const handlers = new Map<string, Handler>();
	// Most tests want the extension working: their session is one in which the user has switched it on.
	const entries: any[] = options.on === false ? [] : [{ type: "custom", customType: "deepseek-enhance", data: { enabled: true } }];
	const notices: string[] = [];
	const status = new Map<string, string | undefined>();
	const analystCalls: any[] = [];
	let command: { handler: (args: string, ctx: any) => Promise<void> } | undefined;
	const ctx = {
		model,
		hasUI: options.hasUI ?? true,
		...(options.usage ? { getContextUsage: () => options.usage } : {}),
		ui: { setStatus: (key: string, text?: string) => status.set(key, text), notify: (text: string) => notices.push(text) },
		sessionManager: { getBranch: () => entries },
		modelRegistry: {
			streamSimple: (_model: unknown, context: any, callOptions: any) => {
				analystCalls.push({ context, callOptions });
				const reply = options.analyst ?? "**Requirements**\n1. make the build pass";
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
const user = (text: string) => ({ role: "user", content: text });
const step = { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", name: "bash" }] };
const failed = { role: "toolResult", isError: true, content: [] };
const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
const analysis = { role: "custom", customType: INTENT_TYPE, content: "analysis" };
const lastText = (result: any): string => result.messages.at(-1).content[0].text;

describe("deepseek-enhance", () => {
	it("does nothing until the user switches it on, and the switch belongs to the session", async () => {
		const h = harness(deepseek, { on: false });
		const sections: Record<string, string> = {};
		expect(await h.fire("before_agent_start", { messageType: "user", prompt: "fix", systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections["deepseek_enhance"]).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeUndefined();
		expect(h.fire("agent_before_settle", { outcome: "completed", continue: false, entries: [], context: { contextMessages: [user("fix"), step, failed, answer] } })).toBeUndefined();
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

	it("adds its protocol for a DeepSeek model and removes it for any other", async () => {
		const sections: Record<string, string> = {};
		await harness(deepseek).fire("before_agent_start", { messageType: "custom", systemPromptOptions: { sections } });
		expect(sections["deepseek_enhance"]).toContain("Deliberate-agent protocol");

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

	it("audits a hand-back once, then lets the confirmation through", () => {
		const h = harness(deepseek);
		h.say("fix the build");
		const worked = [user("fix the build"), step, failed, answer];
		const first = h.fire("agent_before_settle", { outcome: "completed", continue: false, entries: [], context: { contextMessages: worked } });
		expect(first.continue).toBe(true);
		expect(first.entries[0]).toMatchObject({ type: "custom_message", customType: AUDIT_TYPE, display: false });
		expect(first.entries[0].content).toContain('- "fix the build"');

		const audited = [...worked, { role: "custom", customType: AUDIT_TYPE, content: "" }];
		expect(h.fire("context", { messages: audited })).toBeUndefined();
		const second = h.fire("agent_before_settle", { outcome: "completed", continue: false, entries: [], context: { contextMessages: [...audited, answer] } });
		expect(second).toBeUndefined();
	});

	it("does not audit an aborted run, or a run another extension is already continuing", () => {
		const context = { contextMessages: [user("fix"), step, failed, answer] };
		const h = harness(deepseek);
		expect(h.fire("agent_before_settle", { outcome: "aborted", continue: false, entries: [], context })).toBeUndefined();
		expect(h.fire("agent_before_settle", { outcome: "completed", continue: true, entries: [], context })).toBeUndefined();
	});

	it("leaves a headless run alone unless the environment asks it in, whatever the session's switch says", async () => {
		const settle = { outcome: "completed", continue: false, entries: [], context: { contextMessages: [user("fix"), step, failed, answer] } };
		const h = harness(deepseek, { hasUI: false });
		const sections: Record<string, string> = {};
		expect(await h.fire("before_agent_start", { messageType: "user", prompt: "fix", systemPromptOptions: { sections } })).toBeUndefined();
		expect(sections["deepseek_enhance"]).toBeUndefined();
		expect(h.analystCalls).toHaveLength(0);
		expect(h.fire("context", { messages: [user("fix"), step, failed] })).toBeUndefined();
		expect(h.fire("before_provider_request", { payload: { reasoning_effort: "high" } })).toBeUndefined();
		expect(h.fire("agent_before_settle", settle)).toBeUndefined();

		process.env["PI_DEEPSEEK_ENHANCE_HEADLESS"] = "1";
		try {
			const asked = harness(deepseek, { hasUI: false, on: false });
			expect((await asked.prompt("fix")).message.customType).toBe(INTENT_TYPE);
			expect(asked.fire("context", { messages: [user("fix"), step, failed] })).toBeDefined();
			expect(asked.fire("agent_before_settle", settle).continue).toBe(true);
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
