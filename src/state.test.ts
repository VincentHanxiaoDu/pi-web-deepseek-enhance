import { describe, expect, it } from "vitest";
import { askPointsOf } from "./intent.ts";
import { evidenceLog, mergeReviews, parseReview, reviewerInput, reviewMessage, REVIEWERS } from "./review.ts";
import { clip, deriveRun, digest, INTENT_TYPE, type LooseMessage, modelMatches, REVIEW_TYPE, type ReviewDetails, reviewDue, stalled, userTexts, withEffort } from "./state.ts";

const user = (text: string): LooseMessage => ({ role: "user", content: text });
const calls = (...names: string[]): LooseMessage => ({ role: "assistant", stopReason: "toolUse", content: names.map((name) => ({ type: "toolCall", name })) });
const result = (isError = false): LooseMessage => ({ role: "toolResult", isError, content: [{ type: "text", text: "out" }] });
const answer = (text = "done"): LooseMessage => ({ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] });
const review = (verdict: ReviewDetails["verdict"], ...gaps: string[]): LooseMessage => ({ role: "custom", customType: REVIEW_TYPE, content: "review", details: { verdict, gaps } });
const plan = (wanted?: boolean): LooseMessage => ({ role: "custom", customType: INTENT_TYPE, content: "**Done when**\n- the tests pass", details: wanted === undefined ? {} : { review: wanted } });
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
		expect(run).toMatchObject({ phase: "work", step: 1, calls: 2, plainFinal: false });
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

	it("keeps what each review found, and the answer now handed back", () => {
		const run = deriveRun([user("a"), calls("edit"), result(), answer(), review("revise", "tests not run"), calls("bash"), result(), answer("now they pass")]);
		expect(run).toMatchObject({ phase: "work", calls: 2, plainFinal: true, finalAnswer: "now they pass" });
		expect(run.reviews).toEqual([{ verdict: "revise", gaps: ["tests not run"] }]);
	});

	it("is in the review phase right after a review that found gaps, and nowhere after one that passed", () => {
		const worked = [user("a"), calls("bash"), result(), answer()];
		expect(deriveRun([...worked, review("revise", "x")]).phase).toBe("review");
		expect(deriveRun([...worked, review("stalled", "x")]).phase).toBe("review");
		expect(deriveRun([...worked, review("revise", "x"), note]).phase).toBe("review");
		expect(deriveRun([...worked, review("pass")]).phase).toBe("work");
	});

	it("keeps the plan, the criteria and the evidence of the whole run when the user corrects it midway", () => {
		const steered = deriveRun([user("old"), answer(), user("fix it"), plan(true), calls("bash"), result(), user("and keep the log"), user("in /var"), calls("edit"), result(), answer()]);
		expect(steered).toMatchObject({ step: 2, calls: 2, analysed: false, reviewPlanned: true, criteria: "**Done when**\n- the tests pass", plainFinal: true });
		expect(steered.run).toHaveLength(8);
		expect(reviewDue(deriveRun([user("fix it"), plan(false), calls("bash"), result(), user("and keep the log"), calls("edit"), result(), answer()]))).toBe(false);
		// When the user stops a run and asks again, the newest analysis is the plan.
		expect(deriveRun([user("fix it"), plan(false), calls("bash"), result(), user("no, the other one"), plan(true), calls("edit"), result(), answer()]).reviewPlanned).toBe(true);
		// What a short request points at is the reply before the run, not one inside it.
		expect(deriveRun([user("old"), answer("Shall I fix it?"), user("yes"), calls("bash"), result(), user("quickly"), answer("fixed")]).replyBefore).toBe("Shall I fix it?");
		expect(deriveRun([user("fix it"), answer("fixed")]).replyBefore).toBe("");
		// A second message sent before the first was answered belongs to the same request.
		expect(deriveRun([user("old"), answer(), user("fix it"), plan(true), user("in /var"), answer()]).reviewPlanned).toBe(true);
		// A new request after a hand-back starts from nothing, and so does one that follows an aborted answer.
		expect(deriveRun([user("fix it"), plan(true), calls("bash"), result(), answer(), user("thanks"), answer()])).toMatchObject({ calls: 0, reviewPlanned: undefined, criteria: "" });
		// A compacted context may hold no earlier user message: then everything left is the run.
		expect(deriveRun([{ role: "compactionSummary" }, calls("bash"), result(), user("go on"), answer()]).calls).toBe(1);
	});

	it("carries the points left to the user, and the images the user sent with the run", () => {
		const asking: LooseMessage = { role: "custom", customType: INTENT_TYPE, content: "analysis", details: { review: true, ask: ["which account"] } };
		const withImage: LooseMessage = { role: "user", content: [{ type: "text", text: "like this" }, { type: "image", data: "AAAA", mimeType: "image/png" }] };
		const run = deriveRun([user("old"), answer(), withImage, asking, calls("bash"), result(), user("and smaller"), answer()]);
		expect(run.askPoints).toEqual(["which account"]);
		expect(run.requestPictures).toEqual([{ data: "AAAA", mimeType: "image/png" }]);
		expect(deriveRun([user("a"), plan(true), answer()])).toMatchObject({ askPoints: [], requestPictures: [] });
		// An image sent with an earlier request is not part of this one.
		expect(deriveRun([withImage, answer(), user("now the tests"), answer()]).requestPictures).toEqual([]);
	});

	it("carries the plan and the criteria the model wrote when it read the request", () => {
		expect(deriveRun([user("a"), plan(true), calls("bash"), result(), answer()])).toMatchObject({ analysed: true, reviewPlanned: true, criteria: "**Done when**\n- the tests pass" });
		expect(deriveRun([user("a"), plan(false), answer()]).reviewPlanned).toBe(false);
		expect(deriveRun([user("a"), plan(), answer()]).reviewPlanned).toBeUndefined();
		expect(deriveRun([user("old"), plan(true), answer(), user("new"), answer()])).toMatchObject({ analysed: false, criteria: "" });
	});
});

describe("reviewDue", () => {
	const due = (...messages: LooseMessage[]) => reviewDue(deriveRun(messages));

	it("follows the plan the model made: a planned review happens, a declined one does not", () => {
		expect(due(user("a"), plan(true), calls("edit"), result(), answer())).toBe(true);
		expect(due(user("a"), plan(true), answer("it is fixed"))).toBe(true);
		expect(due(user("a"), plan(false), calls("edit"), result(), answer())).toBe(false);
	});

	it("without a plan, reviews work done with tools and never a pure conversation", () => {
		expect(due(user("a"), calls("bash"), result(), answer())).toBe(true);
		expect(due(user("hi"), answer("hello"))).toBe(false);
	});

	it("is not due while the run is still working", () => {
		expect(due(user("a"), plan(true), calls("bash"), result())).toBe(false);
	});

	it("reviews every new answer after a review that found gaps", () => {
		const reviewed = [user("a"), plan(true), calls("bash"), result(), answer(), review("revise", "x")];
		expect(due(...reviewed, calls("bash"), result(), answer())).toBe(true);
		expect(due(...reviewed, answer("which one do you mean?"))).toBe(true);
		expect(due(...reviewed, calls("bash"), result())).toBe(false);
	});

	it("ends with a review that passed, stalled or could not run, however much work follows", () => {
		for (const verdict of ["pass", "stalled", "error"] as const) {
			expect(due(user("a"), plan(true), calls("bash"), result(), answer(), review(verdict), calls("edit"), result(), answer())).toBe(false);
		}
	});
});

describe("stalled", () => {
	it("needs three rounds, and holds when the last two did not beat the best before them", () => {
		expect(stalled([3, 3])).toBe(false);
		expect(stalled([3, 3, 3])).toBe(true);
		expect(stalled([3, 4, 3])).toBe(true);
		expect(stalled([5, 4, 4, 4])).toBe(true);
	});

	it("lets the loop run for as long as the gaps keep reaching a new low", () => {
		expect(stalled([5, 4, 3])).toBe(false);
		expect(stalled([5, 5, 4])).toBe(false);
		expect(stalled([9, 7, 8, 6, 7, 5, 6, 4])).toBe(false);
		expect(stalled([5, 3, 4, 2])).toBe(false);
		// One round without progress is not a stall; the second in a row is.
		expect(stalled([3, 2, 3])).toBe(false);
		expect(stalled([3, 2, 3, 3])).toBe(true);
	});
});

describe("the analysis", () => {
	it("finds the points it leaves to the user, in English or as the analyst usually translates it", () => {
		const reply = "**Open points**\n- which one → verify: list them; if several remain → ask the user\n- 是否先备份 → 询问用户\n2. 删哪个 → 问用户（若只有一个候选则不必）\n- where it lives → verify: look\n\nAsk the user nothing else.";
		expect(askPointsOf(reply)).toEqual(["which one → verify: list them; if several remain → ask the user", "是否先备份 → 询问用户", "删哪个 → 问用户（若只有一个候选则不必）"]);
		expect(askPointsOf("**Open points**\n- where it lives → verify: look")).toEqual([]);
	});
});

describe("the review", () => {
	it("asks one question of each reviewer, and gives all of them the same ground rules", () => {
		expect(REVIEWERS.map((reviewer) => reviewer.name)).toEqual(["work", "answer"]);
		for (const reviewer of REVIEWERS) {
			expect(reviewer.system.match(/Your one question:/g)).toHaveLength(1);
			expect(reviewer.system).toContain("The log is the only evidence there is.");
			expect(reviewer.system).toContain("VERDICT: REVISE");
		}
	});

	it("passes the work only when every reviewer passed it, and keeps every gap any of them found", () => {
		const pass = (text: string) => ({ verdict: "pass" as const, gaps: [], text });
		const revise = (...gaps: string[]) => ({ verdict: "revise" as const, gaps, text: "" });
		expect(mergeReviews([pass("The work holds."), pass("The answer holds.")])).toEqual({ verdict: "pass", gaps: [], text: "The work holds.\nThe answer holds." });
		expect(mergeReviews([revise("a"), pass("fine")])).toMatchObject({ verdict: "revise", gaps: ["a"] });
		expect(mergeReviews([revise("a"), revise("b", "c")])).toMatchObject({ verdict: "revise", gaps: ["a", "b", "c"] });
		// A reviewer that could not be had is no pass; the gaps another one found still stand.
		expect(mergeReviews([pass("fine"), "the call failed"])).toBe("the call failed");
		expect(mergeReviews(["the call failed", revise("a")])).toMatchObject({ verdict: "revise", gaps: ["a"] });
	});

	it("reads a verdict whatever the reviewer wraps it in", () => {
		expect(parseReview("VERDICT: PASS\nEvery criterion has an observation.")).toEqual({ verdict: "pass", gaps: [], text: "Every criterion has an observation." });
		expect(parseReview("**VERDICT: REVISE**\n- the tests were never run → run npm test\n2. the port is a guess")).toMatchObject({ verdict: "revise", gaps: ["the tests were never run → run npm test", "the port is a guess"] });
		expect(parseReview("verdict: revise\nThe answer claims a deploy that the log does not show.")?.gaps).toEqual(["The answer claims a deploy that the log does not show."]);
		expect(parseReview("VERDICT：REVISE\n- 测试没有运行")?.gaps).toEqual(["测试没有运行"]);
		expect(parseReview("VERDICT: REVISE\nTwo gaps:\n- the tests were never run\n  → run npm test\n\n- the port is a guess")?.gaps).toEqual(["the tests were never run → run npm test", "the port is a guess"]);
	});

	it("has no verdict when the reviewer names none, or rejects without saying why", () => {
		expect(parseReview("Looks good to me.")).toBeUndefined();
		expect(parseReview("VERDICT: REVISE")).toBeUndefined();
	});

	it("does not count remarks under a pass as gaps", () => {
		expect(parseReview("VERDICT: PASS\n- checked the tests\n- checked the commit")?.gaps).toEqual([]);
	});

	it("logs each call with what it returned, by id when the results come back out of order", () => {
		const log = evidenceLog(
			[
				{ role: "assistant", content: [{ type: "toolCall", id: "a", name: "bash", arguments: { command: "npm test" } }, { type: "toolCall", id: "b", name: "read", arguments: { path: "x.ts" } }] },
				{ role: "toolResult", toolCallId: "b", content: [{ type: "text", text: "export const x = 1;" }] },
				{ role: "toolResult", toolCallId: "a", isError: true, content: [{ type: "text", text: "1 failed" }, { type: "image", data: "AAAA", mimeType: "image/png" }] },
			],
			1000,
		);
		expect(log).toEqual({ text: 'bash {"command":"npm test"}\n→ (failed) 1 failed [an image, not shown]\n\nread {"path":"x.ts"}\n→ export const x = 1;', images: [] });
	});

	it("shows what a call wrote, not only that it wrote", () => {
		const content = `export const a = 1;\n${"// filler\n".repeat(200)}export const z = 26;`;
		const log = evidenceLog([{ role: "assistant", content: [{ type: "toolCall", name: "write", arguments: { path: "a.js", content } }] }, { role: "toolResult", content: [{ type: "text", text: "ok" }] }], 100_000).text;
		expect(log).toContain("export const z = 26;");
		expect(log).not.toContain("omitted");
	});

	it("when the log does not fit, shortens the oldest calls first and drops them last, and says so", () => {
		const calling = (count: number, chars: number) => {
			const run: LooseMessage[] = [];
			for (let i = 0; i < count; i++) run.push({ role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { n: i } }] }, { role: "toolResult", content: [{ type: "text", text: "x".repeat(chars) }] });
			return run;
		};
		// What was done stays visible: every call is still listed, the newest result is whole, an old one says what it lost.
		const shortened = evidenceLog(calling(3, 1000), 2000).text;
		expect(shortened).toMatch(/^bash \{"n":0\}\n→ x{225} \[…700 chars omitted…\] x{75}\n\nbash \{"n":1\}/);
		expect(shortened).toMatch(/bash \{"n":2\}\n→ x{1000}$/);

		const dropped = evidenceLog(calling(6, 100), 300).text;
		expect(dropped).toMatch(/^\[the first 4 of 6 calls are not shown\]\n\nbash \{"n":4\}/);
		expect(dropped).toContain('bash {"n":5}');
		expect(evidenceLog([{ role: "assistant", content: [{ type: "text", text: "done" }] }], 1000)).toEqual({ text: "(the agent ran no tool in this run)", images: [] });
	});

	it("shows the newest images that fit, each under the label its call carries in the log", () => {
		const looking = (...sizes: number[]) =>
			sizes.flatMap((size, index): LooseMessage[] => [
				{ role: "assistant", content: [{ type: "toolCall", name: "read", arguments: { path: `shot-${index}.png` } }] },
				{ role: "toolResult", content: [{ type: "text", text: "Read image file" }, { type: "image", data: "x".repeat(size), mimeType: "image/png" }] },
			]);
		const all = evidenceLog(looking(10, 10, 10), 10_000, 100);
		expect(all.images.map((image) => image.label)).toEqual(["image 1", "image 2", "image 3"]);
		expect(all.text).toContain('read {"path":"shot-2.png"}\n→ Read image file [image 3]');

		// The oldest go first, and the log says which call's image is missing.
		const tight = evidenceLog(looking(10, 10, 10), 10_000, 25);
		expect(tight.images.map((image) => image.label)).toEqual(["image 1", "image 2"]);
		expect(tight.text).toContain('read {"path":"shot-0.png"}\n→ Read image file [an image, not shown]');
		expect(tight.text).toContain('read {"path":"shot-1.png"}\n→ Read image file [image 1]');
		expect(tight.images[1]?.picture).toEqual({ data: "x".repeat(10), mimeType: "image/png" });

		// An image goes with its call: when the call is dropped from the log, so is the image.
		const dropped = evidenceLog(looking(10, 10, 10), 60, 100);
		expect(dropped.text).toMatch(/^\[the first 2 of 3 calls are not shown\]/);
		expect(dropped.images.map((image) => image.label)).toEqual(["image 3"]);
	});

	it("gives the reviewer the user's words, the criteria, the earlier gaps, the answer and the log", () => {
		const input = reviewerInput({ earlier: ["never touch vendor/"], replyBefore: "Shall I fix the build?", requests: ["fix the build"], criteria: "- npm run build exits 0", previousGaps: ["build not run"], finalAnswer: "The build passes.", log: "bash {}\n→ ok" });
		for (const part of ['- "never touch vendor/"', "Shall I fix the build?", '- "fix the build"', "- npm run build exits 0", "- build not run", "The build passes.", "bash {}\n→ ok"]) expect(input).toContain(part);
		const bare = reviewerInput({ earlier: [], replyBefore: "", requests: ["x"], criteria: "", previousGaps: [], finalAnswer: "y", log: "z" });
		expect(bare).toContain("none was written");
		expect(bare).not.toContain("last reply");
	});

	it("shows the user what the review found", () => {
		expect(reviewMessage({ verdict: "pass", gaps: [] }, 2, "All four criteria have an observation.")).toBe("**Review** (deepseek-enhance) · round 2 · passed\n\nAll four criteria have an observation.");
		expect(reviewMessage({ verdict: "revise", gaps: ["a", "b"] }, 1, "")).toBe("**Review** (deepseek-enhance) · round 1 · 2 gaps\n\n- a\n- b");
		expect(reviewMessage({ verdict: "stalled", gaps: ["a"] }, 3, "")).toContain("1 gap · no progress in two rounds");
		expect(reviewMessage({ verdict: "error", gaps: [] }, 1, "the reviewer's call failed")).toContain("not run");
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
