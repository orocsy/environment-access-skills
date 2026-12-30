import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeMd5FormSign, isMixedJob, looksWrong, nextContent, scrub, servePage, validateJob } from "../skills/secure-key-handoff/scripts/handoff-page.mjs";
import { inferFieldNameBefore, parseMixedText } from "../skills/secure-key-handoff/scripts/mixed-text.mjs";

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

test("mixed-text parser pairs cross-line and blank-line labels, infers manual spans, and redacts safely", () => {
	const fakeKey = "0123456789abcdef0123456789abcdef";
	const fakeSec = "fedcba9876543210fedcba9876543210";
	const fakeNote = "InternalMemo-SecretTag-99";
	const raw = [
		"ERP 正式网关：https://openapi.example.test",
		"APP Key",
		"",
		fakeKey,
		"APP Secret",
		fakeSec,
		`备注：内部代号 ${fakeNote}，公开编码 PUB20260001。`,
	].join("\n");

	const res = parseMixedText(raw, {
		envPrefix: "ERP_",
		publicTokens: ["PUB20260001"],
		manualSpans: [{ value: fakeNote }],
	});
	assert.equal(res.fields.ERP_APP_KEY, fakeKey);
	assert.equal(res.fields.ERP_APP_SECRET, fakeSec);
	assert.equal(res.fields.ERP_CUSTOM_SECRET_1, fakeNote);
	assert.ok(res.redactedText.includes("https://openapi.example.test"));
	assert.ok(res.redactedText.includes("PUB20260001"));
	assert.ok(res.redactedText.includes("<REDACTED:ERP_APP_KEY>"));
	assert.ok(res.redactedText.includes("<REDACTED:ERP_APP_SECRET>"));
	assert.ok(!res.redactedText.includes(fakeKey) && !res.redactedText.includes(fakeSec) && !res.redactedText.includes(fakeNote));

	// Preceding-label lookback when user manually selects value after blank line
	assert.equal(inferFieldNameBefore(raw, raw.indexOf(fakeKey), { envPrefix: "ERP_" }), "ERP_APP_KEY");
	assert.equal(inferFieldNameBefore(raw, raw.indexOf(fakeSec), { envPrefix: "ERP_" }), "ERP_APP_SECRET");
	const manualOnly = parseMixedText(raw, {
		envPrefix: "ERP_",
		manualSpans: [
			{ start: raw.indexOf(fakeSec), end: raw.indexOf(fakeSec) + fakeSec.length, value: fakeSec, name: "" },
			{ start: raw.indexOf(fakeKey), end: raw.indexOf(fakeKey) + fakeKey.length, value: fakeKey, name: "ERP_CUSTOM_SECRET_2" },
		],
	});
	assert.equal(manualOnly.fields.ERP_APP_SECRET, fakeSec);
	assert.equal(manualOnly.fields.ERP_APP_KEY, fakeKey);

	// Unmark removes a detected secret
	const unmarked = parseMixedText(`APP Key\n\n${fakeKey}\n`, { envPrefix: "ERP_", unmarkedValues: [fakeKey] });
	assert.equal(Object.keys(unmarked.fields).length, 0);
	assert.ok(unmarked.redactedText.includes(fakeKey));

	// Multi-secret scrub wipes every secret and chunk
	const cleaned = scrub(`err ${fakeKey} and ${fakeSec.slice(0, 8)}`, { a: fakeKey, b: fakeSec });
	assert.ok(!cleaned.includes(fakeKey) && !cleaned.includes(fakeSec.slice(0, 8)));
});

test("mixed-text local page previews, verifies md5-form, saves 0600 env/json and redactedOut zero-leak", async (t) => {
	const fakeKey = "aabbccddeeff00112233445566778899";
	const fakeSec = "99887766554433221100ffeeddccbbaa";
	const fakeTok = "11223344556677889900aabbccddeeff";
	const dir = await mkdtemp(join(tmpdir(), "handoff-mixed-"));
	let signMatched = false;
	const service = createServer(async (request, response) => {
		const chunks = [];
		for await (const c of request) chunks.push(c);
		const form = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
		const gotSign = form.sign;
		delete form.sign;
		signMatched = gotSign === computeMd5FormSign(fakeSec, form);
		response.writeHead(signMatched ? 200 : 401, { "content-type": "application/json" });
		response.end(JSON.stringify(signMatched ? { code: 0, msg: "ok" } : { code: 401, msg: `bad ${fakeKey} ${fakeSec}` }));
	});
	await new Promise((done) => service.listen(0, "127.0.0.1", done));
	t.after(async () => {
		service.closeAllConnections();
		service.close();
		await rm(dir, { recursive: true, force: true });
	});

	const envPath = join(dir, "vault", "erp.env");
	const jsonPath = join(dir, "vault", "erp.json");
	const redPath = join(dir, "inbox", "context.redacted.md");
	const job = {
		title: "ERP 混合文本交接",
		extractFromText: true,
		envPrefix: "ERP_",
		fields: [
			{ name: "ERP_APP_KEY", aliases: ["APP Key"], required: true },
			{ name: "ERP_APP_SECRET", aliases: ["APP Secret"], required: true },
		],
		redactedOut: redPath,
		verify: {
			mode: "md5-form",
			url: `http://127.0.0.1:${service.address().port}/open/shops/query`,
			appKeyField: "ERP_APP_KEY",
			appSecretField: "ERP_APP_SECRET",
			accessTokenField: "ERP_ACCESS_TOKEN",
			skipIfMissingToken: true,
			extraParams: { biz: { page_index: 1 } },
			contains: '"code":0',
		},
		saveTo: [
			{ type: "env-file", path: envPath, values: { ERP_BASE_URL: "https://openapi.example.test" } },
			{ type: "json-file", path: jsonPath, field: "credentials" },
		],
	};
	assert.equal(isMixedJob(job), true);
	assert.equal(validateJob(job), job);

	const said = [];
	const seen = [];
	let ready;
	const opened = new Promise((done) => (ready = done));
	const finished = servePage({
		job,
		minutes: 5,
		say: (line) => said.push(line),
		onReady: ready,
	});
	const address = await opened;
	const origin = new URL(address).origin;
	const rawText = `正式地址：https://openapi.example.test\nAPP Key\n\n${fakeKey}\nAPP Secret\n${fakeSec}\naccess_token: ${fakeTok}\n`;

	const prevRes = await fetch(`${address}preview`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: origin },
		body: JSON.stringify({ rawText }),
	});
	const prev = await prevRes.json();
	assert.equal(prev.items.length, 3);
	assert.ok(!JSON.stringify(prev).includes(fakeKey));

	const saveRes = await fetch(`${address}key`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: origin },
		body: JSON.stringify({ rawText, to: [0, 1] }),
	});
	const saveJson = await saveRes.json();
	seen.push(JSON.stringify(saveJson));
	assert.equal(saveJson.done, true);
	assert.equal(signMatched, true);
	const outcome = await finished;
	assert.deepEqual(outcome, { done: true, saved: [0, 1] });

	if (process.platform !== "win32") {
		assert.equal((await stat(envPath)).mode & 0o777, 0o600);
		assert.equal((await stat(jsonPath)).mode & 0o777, 0o600);
	}
	const envTxt = await readFile(envPath, "utf8");
	assert.ok(envTxt.includes(`ERP_APP_KEY='${fakeKey}'`));
	assert.ok(envTxt.includes(`ERP_APP_SECRET='${fakeSec}'`));
	assert.ok(envTxt.includes(`ERP_ACCESS_TOKEN='${fakeTok}'`));
	assert.ok(envTxt.includes("ERP_BASE_URL='https://openapi.example.test'"));

	const redTxt = await readFile(redPath, "utf8");
	assert.ok(redTxt.includes("正式地址：https://openapi.example.test"));
	for (const s of [fakeKey, fakeSec, fakeTok]) {
		assert.ok(!redTxt.includes(s));
		assert.ok(!said.join("\n").includes(s));
		assert.ok(!seen.join("\n").includes(s));
	}
});
