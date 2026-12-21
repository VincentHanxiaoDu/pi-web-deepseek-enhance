import { describe, expect, it } from "vitest";
import { AUDIT_TYPE, auditDue, clip, deriveRun, digest, type LooseMessage, modelMatches, userTexts, withEffort } from "./state.ts";

const user = (text: string): LooseMessage => ({ role: "user", content: text });
const calls = (...names: string[]): LooseMessage => ({ role: "assistant", stopReason: "toolUse", content: names.map((name) => ({ type: "toolCall", name })) });
const result = (isError = false): LooseMessage => ({ role: "toolResult", isError, content: [{ type: "text", text: "out" }] });
const answer = (text = "done"): LooseMessage => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const audit: LooseMessage = { role: "custom", customType: AUDIT_TYPE, content: "audit" };
const note: LooseMessage = { role: "custom", customType: "memory-recall", content: "note" };

describe("deriveRun", () => {
	it("is in the intent phase while a user message is unanswered, even behind another extension's note", () => {
		expect(deriveRun([user("fix it")]).phase).toBe("intent");
		expect(deriveRun([user("old"), answer(), user("fix it"), note]).phase).toBe("intent");
	});

	it("treats a message sent mid-run as a new intent", () => {
		expect(deriveRun([user("task"), calls("bash"), result(), user("use the other tool")])).toMatchObject({ phase: "intent", step: 0 });
	});

	it("counts steps and calls after the last user message only", () => {
		const run = deriveRun([user("a"), calls("bash"), result(), answer(), user("b"), calls("read", "bash"), result(), result()]);
		expect(run).toMatchObject({ phase: "work", step: 1, callsSinceCheck: 2, plainFinal: false });
	});

	it("counts only the unbroken run of failed tool rounds at the end", () => {
		const failedThenOk = [user("a"), calls("bash"), result(true), calls("bash"), result()];
		expect(deriveRun(failedThenOk).failStreak).toBe(0);
		expect(deriveRun([...failedThenOk, calls("bash", "read"), result(), result(true), calls("bash"), result(true)]).failStreak).toBe(2);
	});

	it("is not thrown off by a prompt patch or a summary between the turns", () => {
		const patch: LooseMessage = { role: "system", content: "" };
		expect(deriveRun([user("fix it"), patch]).phase).toBe("intent");
		expect(deriveRun([user("a"), calls("bash"), result(), answer(), patch]).plainFinal).toBe(true);
	});

	it("works on a context that compaction left without any user message", () => {
		expect(deriveRun([{ role: "compactionSummary" }, calls("bash"), result()])).toMatchObject({ phase: "work", step: 1 });
	});

	it("sees an ordinary answer as a hand-back, and a run that ends on a tool call as not one", () => {
		expect(deriveRun([user("a"), calls("bash"), result(), answer()]).plainFinal).toBe(true);
		expect(deriveRun([user("a"), calls("structured_output"), result()]).plainFinal).toBe(false);
		expect(deriveRun([user("a"), { role: "assistant", stopReason: "error", content: [] }]).plainFinal).toBe(false);
	});

	it("restarts the work count at each audit", () => {
		const run = deriveRun([user("a"), calls("edit"), result(), answer(), audit, calls("bash"), result(), answer()]);
		expect(run).toMatchObject({ phase: "work", audits: 1, callsSinceCheck: 1, editsSinceCheck: 0, plainFinal: true });
		expect(deriveRun([user("a"), calls("bash"), result(), answer(), audit]).phase).toBe("audit");
	});
});

describe("auditDue", () => {
	const state = (messages: LooseMessage[]) => deriveRun(messages);

	it("audits the first hand-back after any tool call, and never a pure conversation", () => {
		expect(auditDue(state([user("a"), calls("bash"), result(), answer()]), 3)).toBe(true);
		expect(auditDue(state([user("hi"), answer("hello")]), 3)).toBe(false);
	});

	it("does not audit again when the audit only ran a few checks", () => {
		expect(auditDue(state([user("a"), calls("bash"), result(), answer(), audit, calls("bash", "bash"), result(), result(), answer()]), 3)).toBe(false);
	});

	it("audits again after real work: an edit, or more calls than a verification pass", () => {
		const afterAudit = [user("a"), calls("bash"), result(), answer(), audit];
		expect(auditDue(state([...afterAudit, calls("edit"), result(), answer()]), 3)).toBe(true);
		expect(auditDue(state([...afterAudit, calls(...Array<string>(8).fill("bash")), answer()]), 3)).toBe(true);
	});

	it("stops at the limit", () => {
		expect(auditDue(state([user("a"), calls("edit"), result(), answer(), audit, calls("edit"), result(), answer()]), 1)).toBe(false);
	});
});

describe("history helpers", () => {
	it("reads user texts from session entries and ignores everything else", () => {
		const entries = [
			{ type: "message", message: user("one") },
			{ type: "message", message: answer() },
			{ type: "custom_message" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: " two " }, { type: "image" }] } },
		];
		expect(userTexts(entries)).toEqual(["one", "two"]);
	});

	it("clips long text but keeps its end", () => {
		const clipped = clip(`${"a".repeat(500)}END`, 100);
		expect(clipped.length).toBeLessThan(140);
		expect(clipped.endsWith("END")).toBe(true);
		expect(clip("short", 100)).toBe("short");
	});

	it("folds repeated messages into their latest position", () => {
		expect(digest(["gate prompt", "do x", "gate  prompt", "do y"])).toEqual(["do x", "gate prompt (sent 2 times)", "do y"]);
	});

	it("drops ordinary old messages before standing rules when the list is too long", () => {
		const kept = digest(["never restart the daemon", "q1", "不要改 vendor", "q2", "q3", "q4"], 4);
		expect(kept).toEqual(["never restart the daemon", "不要改 vendor", "q3", "q4"]);
	});
});

describe("modelMatches", () => {
	it("matches on id, name or provider, in any case", () => {
		expect(modelMatches({ provider: "local", id: "deepseek-v4.1-flash" })).toBe(true);
		expect(modelMatches({ provider: "x", id: "m1", name: "DeepSeek V4" })).toBe(true);
		expect(modelMatches({ provider: "anthropic", id: "claude-opus-5" })).toBe(false);
		expect(modelMatches(undefined)).toBe(false);
	});
});

describe("withEffort", () => {
	it("raises the effort in each wire format", () => {
		expect(withEffort({ model: "m", reasoning_effort: "low" }, "max")).toEqual({ model: "m", reasoning_effort: "max" });
		expect(withEffort({ reasoning: { effort: "high", summary: "auto" } }, "max")).toEqual({ reasoning: { effort: "max", summary: "auto" } });
		expect(withEffort({ output_config: { effort: "low" } }, "max")).toEqual({ output_config: { effort: "max" } });
	});

	it("leaves a request alone when thinking is off, already at the target, or absent", () => {
		expect(withEffort({ reasoning_effort: "none" }, "max")).toBeUndefined();
		expect(withEffort({ reasoning_effort: "max" }, "max")).toBeUndefined();
		expect(withEffort({ messages: [] }, "max")).toBeUndefined();
		expect(withEffort(null, "max")).toBeUndefined();
	});
});
