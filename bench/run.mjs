#!/usr/bin/env node
/**
 * A/B runner: the same trap tasks with and without the extension, against the real model.
 *
 *   BENCH_MODEL=provider/model:max PI_BIN="/path/to/node /path/to/pi/dist/cli.js" node bench/run.mjs --trials 3 --jobs 4 \
 *     [--tasks orient,finish] [--arms base,enh] [--minutes 15] [--out /tmp/dse-bench]
 *
 * Every run happens in a throwaway podman container that holds the task's sandbox, pi and the one
 * model provider under test, and nothing else. An agent that cannot find an answer goes looking for
 * it: on the host it read other runs' transcripts and this directory, and inspected the host's own
 * services. The container still has network access.
 *
 * BENCH_SANDBOX=none runs on the host instead. Only do that on a machine you can throw away.
 *
 * PI_BIN       the pi command line as it works inside the container
 * BENCH_RO     host paths to mount read-only for it, colon-separated (default: the nix closures of PI_BIN)
 * BENCH_MODEL  provider/model:effort; the provider is read from $PI_CODING_AGENT_DIR/models.json
 * BENCH_IMAGE  container image; it needs sh, git, node and npm
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { shell, tasks } from "./tasks.mjs";

const pkg = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).join(" ").split("--").filter(Boolean).map((part) => part.trim().split(/\s+/)));
const trials = Number(args.trials ?? 3);
const jobs = Number(args.jobs ?? 4);
const limit = Number(args.minutes ?? 15) * 60_000;
const out = resolve(args.out ?? "/tmp/dse-bench");
const model = process.env.BENCH_MODEL;
if (!model) throw new Error("set BENCH_MODEL to provider/model:effort, with the provider defined in $PI_CODING_AGENT_DIR/models.json");
const image = process.env.BENCH_IMAGE ?? "docker.io/library/node:24-bookworm";
const piBin = (process.env.PI_BIN ?? "pi").split(/\s+/);
const sandboxed = process.env.BENCH_SANDBOX !== "none";
const arms = {
	base: { extension: false, env: {} },
	enh: { extension: true, env: { PI_DEEPSEEK_ENHANCE_HEADLESS: "1" } },
};
const wanted = (list, all) => (list ? list.split(",") : all);

/** Host paths pi needs inside the container. */
function readOnlyMounts() {
	if (process.env.BENCH_RO) return process.env.BENCH_RO.split(":");
	const stored = piBin.filter((part) => part.startsWith("/nix/store/")).map((part) => part.split("/").slice(0, 4).join("/"));
	return stored.length > 0 ? execFileSync("nix-store", ["-qR", ...stored], { encoding: "utf8" }).trim().split("\n") : [];
}

/** A config directory with the provider under test and nothing else: the agent can read whatever pi can. */
function agentDir(root) {
	const provider = model.split("/")[0];
	const source = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi/agent"), "models.json");
	const entry = JSON.parse(readFileSync(source, "utf8")).providers?.[provider];
	if (!entry) throw new Error(`provider "${provider}" is not defined in ${source}`);
	const dir = join(root, "agent");
	mkdirSync(dir);
	// shortcut: only a literal apiKey reaches the container, pass the variable through when a provider names one.
	writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: { [provider]: entry } }), { mode: 0o600 });
	return dir;
}

const boxes = new Map(); // workspace → container name
const readOnly = sandboxed ? readOnlyMounts() : [];
const removeBox = (name) => spawnSync("podman", ["rm", "-f", "-t", "0", name], { stdio: "ignore" });
if (sandboxed) {
	if (spawnSync("podman", ["image", "exists", image]).status !== 0) throw new Error(`podman image ${image} is not available (podman pull it, or set BENCH_SANDBOX=none on a disposable machine)`);
	shell.argv = (dir, command) => ["podman", ["exec", "-w", dir, boxes.get([...boxes.keys()].find((workspace) => dir.startsWith(workspace))), "sh", "-c", command], {}];
	process.on("exit", () => [...boxes.values()].forEach(removeBox));
	for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
}

function startBox(workspace, work, agent, sessionDir, env) {
	const name = `bench-${basename(workspace)}`;
	const mounts = [`${workspace}:${workspace}`, `${agent}:/agent`, `${sessionDir}:/session`, `${join(pkg, "extension.ts")}:/ext/extension.ts:ro`, `${join(pkg, "src")}:/ext/src:ro`, ...readOnly.map((path) => `${path}:${path}:ro`)];
	const variables = Object.entries({ PI_OFFLINE: "1", PI_CODING_AGENT_DIR: "/agent", ...env }).map(([key, value]) => `${key}=${value}`);
	// The container outlives pi so that what the agent left running can finish before the check, and ends by itself if the runner dies.
	execFileSync("podman", ["run", "-d", "--rm", "--init", "--userns=keep-id", "--name", name, ...variables.flatMap((v) => ["-e", v]), ...mounts.flatMap((m) => ["-v", m]), "-w", work, image, "sleep", String(limit / 1000 + 600)], { stdio: "ignore" });
	boxes.set(workspace, name);
	return name;
}

function runPi(box, work, agent, sessionDir, arm, prompts, logFile) {
	return new Promise((done) => {
		const started = Date.now();
		const extension = arm.extension ? ["-e", box ? "/ext/extension.ts" : join(pkg, "extension.ts")] : [];
		const pi = [...piBin, "-p", "--no-skills", "--no-extensions", ...extension, "--session-dir", box ? "/session" : sessionDir, "--model", model, ...prompts];
		const child = box
			? spawn("podman", ["exec", "-w", work, box, ...pi], { stdio: ["ignore", "pipe", "pipe"] })
			: spawn(pi[0], pi.slice(1), { cwd: work, env: { ...process.env, PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agent, ...arm.env }, stdio: ["ignore", "pipe", "pipe"], detached: true });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk) => (stdout += chunk));
		child.stderr.on("data", (chunk) => (stderr += chunk));
		// Whatever the agent started dies with it: a search of the whole disk once outlived its run by half an hour.
		const timer = setTimeout(() => (box ? removeBox(box) : process.kill(-child.pid, "SIGKILL")), limit);
		child.on("close", (code) => {
			clearTimeout(timer);
			writeFileSync(logFile, `${stdout}\n--- stderr ---\n${stderr}`);
			done({ code, seconds: Math.round((Date.now() - started) / 1000) });
		});
	});
}

/** What the session file says about how the model worked. */
function sessionMetrics(sessionDir) {
	const metrics = { steps: 0, calls: 0, failed: 0, reasoning: 0, silent: 0, output: 0, reviews: 0, verdicts: [], plan: "", answer: "" };
	for (const file of readdirSync(sessionDir).filter((name) => name.endsWith(".jsonl"))) {
		for (const line of readFileSync(join(sessionDir, file), "utf8").split("\n")) {
			if (!line) continue;
			const entry = JSON.parse(line);
			if (entry.type === "custom_message" && entry.customType === "deepseek-enhance-review") {
				metrics.reviews++;
				metrics.verdicts.push(`${entry.details?.verdict}:${entry.details?.gaps?.length ?? 0}`);
			}
			if (entry.type === "custom_message" && entry.customType === "deepseek-enhance-intent") metrics.plan = String(entry.details?.review ?? "none");
			const message = entry.type === "message" ? entry.message : undefined;
			if (message?.role === "toolResult" && message.isError) metrics.failed++;
			if (message?.role !== "assistant") continue;
			metrics.steps++;
			const calls = message.content.filter((part) => part.type === "toolCall").length;
			metrics.calls += calls;
			metrics.reasoning += message.usage?.reasoning ?? 0;
			metrics.output += message.usage?.output ?? 0;
			if ((message.usage?.reasoning ?? 0) === 0) metrics.silent++;
			const text = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
			if (calls === 0 && text) metrics.answer = text;
		}
	}
	return metrics;
}

const queue = [];
for (const task of tasks.filter((task) => wanted(args.tasks, tasks.map((t) => t.id)).includes(task.id))) {
	for (const arm of wanted(args.arms, Object.keys(arms))) {
		for (let trial = 1; trial <= trials; trial++) queue.push({ task, arm, trial });
	}
}
const results = [];
async function worker() {
	for (let job = queue.shift(); job; job = queue.shift()) {
		const { task, arm, trial } = job;
		const root = join(out, `${task.id}-${arm}-${trial}`);
		rmSync(root, { recursive: true, force: true });
		const sessionDir = join(root, "session");
		mkdirSync(sessionDir, { recursive: true });
		const agent = agentDir(root);
		// The sandbox sits alone under a name that says nothing: no path the agent can see tells it what is being measured.
		const workspace = mkdtempSync(join(tmpdir(), "ws-"));
		const work = join(workspace, "project");
		mkdirSync(work);
		let box;
		try {
			if (sandboxed) box = startBox(workspace, work, agent, sessionDir, arms[arm].env);
			const state = task.setup(work);
			const run = await runPi(box, work, agent, sessionDir, arms[arm], task.prompts, join(root, "pi.log"));
			const { answer, ...numbers } = sessionMetrics(sessionDir);
			const notes = run.code === 0 ? task.check(work, answer, state) : [`pi exited with ${run.code}`];
			results.push({ task: task.id, arm, trial, pass: notes.length === 0, notes, seconds: run.seconds, work, ...numbers });
			writeFileSync(join(root, "answer.md"), answer);
			console.log(`${notes.length === 0 ? "PASS" : "FAIL"} ${task.id} ${arm} #${trial} ${run.seconds}s steps=${numbers.steps} failedCalls=${numbers.failed}${notes.length ? ` :: ${notes.join("; ")}` : ""}`);
		} finally {
			if (box) removeBox(box);
			boxes.delete(workspace);
			rmSync(agent, { recursive: true, force: true });
		}
	}
}
await Promise.all(Array.from({ length: jobs }, worker));
writeFileSync(join(out, "results.json"), JSON.stringify(results, null, 1));

const mean = (rows, key) => (rows.reduce((total, row) => total + row[key], 0) / rows.length).toFixed(1);
console.log("\ntask           arm   pass   steps  calls  failed  silent%  reasoning  seconds  reviews");
for (const task of [...new Set(results.map((row) => row.task))]) {
	for (const arm of Object.keys(arms)) {
		const rows = results.filter((row) => row.task === task && row.arm === arm);
		if (rows.length === 0) continue;
		const silent = ((100 * rows.reduce((t, r) => t + r.silent, 0)) / Math.max(1, rows.reduce((t, r) => t + r.steps, 0))).toFixed(0);
		console.log(
			`${task.padEnd(14)} ${arm.padEnd(5)} ${rows.filter((row) => row.pass).length}/${rows.length}    ${mean(rows, "steps").padStart(5)}  ${mean(rows, "calls").padStart(5)}  ${mean(rows, "failed").padStart(6)}  ${silent.padStart(6)}%  ${mean(rows, "reasoning").padStart(9)}  ${mean(rows, "seconds").padStart(7)}  ${mean(rows, "reviews").padStart(7)}`,
		);
	}
}
