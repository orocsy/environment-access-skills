import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { looksWrong, nextContent, scrub, servePage, validateJob } from "../skills/secure-key-handoff/scripts/handoff-page.mjs";

const GOOD = "synthetic-good-key-0123456789abcdef";
const BAD = "synthetic-bad-key-fedcba9876543210";
const values = { provider: "example", base_url: "https://api.example.test/v1", model: { id: "demo-1" } };

async function scenario(t, { drive, places, ghCode = 0, prepare, minutes = 5 }) {
	const dir = await mkdtemp(join(tmpdir(), "handoff-page-"));
	const service = createServer((request, response) => {
		request.resume();
		const ok = request.headers.authorization === `Bearer ${GOOD}`;
		response.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
		response.end(JSON.stringify(ok ? { choices: [] } : { error: { message: `invalid token ${request.headers.authorization}` } }));
	});
	await new Promise((done) => service.listen(0, "127.0.0.1", done));
	t.after(async () => {
		service.closeAllConnections();
		service.close();
		await rm(dir, { recursive: true, force: true });
	});
	await prepare?.(dir);
	const calls = [];
	const said = [];
	const seen = [];
	let ready;
	const opened = new Promise((done) => (ready = done));
	const finished = servePage({
		job: {
			title: "示例密钥 <b>交接</b>",
			verify: { url: `http://127.0.0.1:${service.address().port}/chat`, body: { model: "demo-1" }, contains: '"choices"' },
			saveTo: places(dir),
		},
		minutes,
		run: async (command, args, input) => {
			calls.push({ command, args, input });
			return { code: ghCode, out: ghCode ? `denied ${input}` : "" };
		},
		say: (line) => said.push(line),
		onReady: ready,
	});
	const address = await opened;
	const origin = new URL(address).origin;
	const post = async (body, headers = {}) => {
		const response = await fetch(`${address}key`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: origin, ...headers },
			body: JSON.stringify(body),
		});
		const raw = await response.text();
		seen.push(raw);
		return { status: response.status, ...(raw ? JSON.parse(raw) : {}) };
	};
	await drive({ dir, address, origin, post });
	const outcome = await finished;
	for (const key of [GOOD, BAD]) {
		assert.ok(!said.join("\n").includes(key) && !seen.join("\n").includes(key), "a key is shown");
		assert.ok(!calls.some((call) => call.args.join(" ").includes(key)), "a key is in command arguments");
	}
	return { dir, outcome, calls };
}
const github = { type: "github-secret", repo: "example/app", environment: "test", name: "DEMO_API_KEY" };
const jsonFile = (dir) => ({ type: "json-file", path: join(dir, "keys", "demo.json"), field: "api_key", values });

test("a key the provider accepts is saved to the private file and to GitHub", async (t) => {
	const { dir, outcome, calls } = await scenario(t, {
		places: (d) => [jsonFile(d), github],
		drive: async ({ address, origin, post }) => {
			const page = await fetch(address);
			const html = await page.text();
			assert.equal(page.headers.get("cache-control"), "no-store");
			assert.match(page.headers.get("content-security-policy"), /default-src 'none'/);
			assert.ok(html.includes('type="password"') && !html.includes("<b>交接"));
			assert.equal((await fetch(`${origin}/`)).status, 404);
			assert.equal((await post({ key: GOOD, to: [0] }, { Origin: "https://example.test" })).status, 403);
			assert.equal((await post({ key: GOOD, to: [0] }, { "Content-Type": "text/plain" })).status, 403);
			const other = await new Promise((done) =>
				httpRequest(address, { headers: { Host: "evil.example.test" } }, (r) => done(r.resume().statusCode)).end(),
			);
			assert.equal(other, 403);
			const refused = await post({ key: BAD, to: [0, 1] });
			assert.ok(!refused.done && refused.lines[0].text.includes("401"));
			assert.ok(!(await post({ key: GOOD, to: [] })).done);
			assert.ok(!(await post({ key: GOOD, to: [7] })).done);
			assert.ok((await post({ key: ` ${GOOD}\n`, to: [0, 1] })).done);
		},
	});
	assert.deepEqual(outcome, { done: true, saved: [0, 1] });
	const file = join(dir, "keys", "demo.json");
	assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { ...values, api_key: GOOD });
	if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
	assert.deepEqual(await readdir(join(dir, "keys")), ["demo.json"]);
	assert.deepEqual(calls, [
		{ command: "gh", args: ["secret", "set", "DEMO_API_KEY", "--repo", "example/app", "--env", "test"], input: GOOD },
	]);
});
test("an unticked place is left alone and an existing file keeps its other fields", async (t) => {
	const { dir, outcome, calls } = await scenario(t, {
		places: (d) => [jsonFile(d), github],
		prepare: async (d) => {
			await mkdir(join(d, "keys"));
			await writeFile(join(d, "keys", "demo.json"), JSON.stringify({ api_key: "old", note: "kept" }));
		},
		drive: async ({ post }) => assert.ok((await post({ key: GOOD, to: [0] })).done),
	});
	assert.deepEqual(outcome.saved, [0]);
	assert.equal(calls.length, 0);
	assert.deepEqual(JSON.parse(await readFile(join(dir, "keys", "demo.json"), "utf8")), { ...values, note: "kept", api_key: GOOD });
});
test("a failed place is reported, the page stays open, and it closes after 8 tries", async (t) => {
	const { outcome } = await scenario(t, {
		places: (d) => [jsonFile(d), github],
		ghCode: 1,
		drive: async ({ post }) => {
			for (let i = 1; i <= 8; i++) {
				const result = await post({ key: GOOD, to: [0, 1] });
				assert.equal(result.done, false);
				assert.equal(result.over, i === 8);
				assert.ok(result.lines.some((line) => !line.ok && line.text.includes("GitHub")));
			}
		},
	});
	assert.deepEqual(outcome, { done: false, saved: [0] });
});
test("a file inside a Git checkout is refused, and an unused page expires", async (t) => {
	const { dir, outcome } = await scenario(t, {
		minutes: 0.02,
		places: (d) => [{ type: "secret-file", path: join(d, "repo", "demo.secret") }],
		prepare: (d) => mkdir(join(d, "repo", ".git"), { recursive: true }),
		drive: async ({ post }) => assert.ok(!(await post({ key: GOOD, to: [0] })).done),
	});
	assert.deepEqual(outcome, { done: false, saved: [] });
	assert.deepEqual(await readdir(join(dir, "repo")), [".git"]);
});
test("env files keep other lines; odd input and unsafe job files are refused", () => {
	const to = { type: "env-file", name: "DEMO_API_KEY" };
	assert.equal(nextContent(to, null, GOOD), `DEMO_API_KEY='${GOOD}'\n`);
	assert.equal(
		nextContent(to, `# note\nexport DEMO_API_KEY="old"\nOTHER=1\nDEMO_API_KEY=older\n`, GOOD),
		`# note\nexport DEMO_API_KEY='${GOOD}'\nOTHER=1\n`,
	);
	assert.throws(() => nextContent({ type: "json-file", field: "k" }, "[1]", GOOD));
	for (const value of ["", "short", "two words 123456", "密钥密钥密钥密钥密钥"]) assert.ok(looksWrong(value));
	assert.equal(looksWrong(GOOD), "");
	const quoted = scrub(`Incorrect key ${BAD.slice(0, 6)}***${BAD.slice(-4)} given`, BAD);
	assert.ok(!quoted.includes(BAD.slice(0, 6)) && !quoted.includes(BAD.slice(-4)) && quoted.includes("Incorrect"));
	const job = { title: "x", saveTo: [github] };
	assert.equal(validateJob(job), job);
	for (const change of [
		{ title: "" },
		{ saveTo: [] },
		{ saveTo: [{ ...github, repo: "--help" }] },
		{ saveTo: [{ ...github, name: "a b" }] },
		{ verify: { url: "http://api.example.test" } },
		{ verify: { url: "https://user:pw@api.example.test" } },
	])
		assert.throws(() => validateJob({ ...job, ...change }), /Job file/);
});
