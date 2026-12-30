#!/usr/bin/env node
// Hand-over page for someone sitting at this computer.
// Supports two backward-compatible modes:
//   1. Classic single-key mode (`!isMixedJob(job)`): password input, unchanged behavior.
//   2. Mixed free-text / multi-field mode (`isMixedJob(job)`): paste arbitrary mixed text,
//      cross-line & blank-line label pairing (`APP Key\n\n<val>`), manual span mark/unmark
//      with preceding-label name inference, redacted context preview & `redactedOut` file,
//      multi-field `saveTo`, and optional `md5-form` signed verification.
//
// The key(s) are never printed, never put in arguments, and never written to a log.
//
//   node handoff-page.mjs --job job.json [--minutes 60] [--open true]
//   node handoff-page.mjs --job job.json --check true    asks for no key
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { outsideGit } from "./handoff.mjs";
import { assertZeroLeak, inferFieldNameBefore, parseMixedText } from "./mixed-text.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPES = ["json-file", "env-file", "secret-file", "github-secret"];
const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 200) => typeof v === "string" && v.trim() !== "" && v.length <= max;
const local = (to) => to.type !== "github-secret";
const expand = (path) => resolve(path.replace(/^~(?=[\\/])/, homedir()));

export const isMixedJob = (job) => Boolean(job?.extractFromText || Array.isArray(job?.fields) || job?.redactedOut !== undefined);

export function validateJob(job) {
	const bad = (why) => {
		throw new Error(`Job file: ${why}`);
	};
	if (!plain(job) || !text(job.title)) bad("title is required");
	if (!Array.isArray(job.saveTo) || !job.saveTo.length) bad("saveTo needs at least one place");
	const mixed = isMixedJob(job);

	if (job.envPrefix !== undefined && !/^[A-Z][A-Z0-9_]{0,24}$/.test(job.envPrefix)) bad("envPrefix is not valid");
	if (job.redactedOut !== undefined && !text(job.redactedOut, 1000)) bad("redactedOut must be a path");
	if (job.fields !== undefined) {
		if (!Array.isArray(job.fields) || !job.fields.length || job.fields.length > 20) bad("fields must be a list of 1..20 entries");
		for (const f of job.fields) {
			if (!plain(f) || !NAME.test(f.name ?? "")) bad("each field needs a valid name");
			if (f.aliases !== undefined && (!Array.isArray(f.aliases) || !f.aliases.every((a) => typeof a === "string"))) bad("field aliases must be strings");
			if (f.required !== undefined && typeof f.required !== "boolean") bad("field required must be boolean");
		}
	}

	for (const to of job.saveTo) {
		if (!plain(to) || !TYPES.includes(to.type)) bad(`saveTo type must be one of ${TYPES.join(", ")}`);
		if (local(to) && !text(to.path, 1000)) bad(`${to.type} needs a path`);
		if (to.type === "json-file") {
			if (to.values !== undefined && !plain(to.values)) bad("json-file values must be an object");
			if (!mixed && !NAME.test(to.field ?? "")) bad("json-file needs a field, and values must be an object");
			if (mixed && to.field !== undefined && !NAME.test(to.field)) bad("json-file field is not valid");
			if (mixed && to.from !== undefined && !NAME.test(to.from)) bad("json-file from is not valid");
		}
		if (to.type === "env-file") {
			if (to.values !== undefined && !plain(to.values)) bad("env-file values must be an object");
			if (!mixed && !NAME.test(to.name ?? "")) bad("env-file needs a name");
			if (mixed && to.name !== undefined && !NAME.test(to.name)) bad("env-file name is not valid");
			if (mixed && to.from !== undefined && !NAME.test(to.from)) bad("env-file from is not valid");
		}
		if (to.type === "secret-file" && mixed && to.from !== undefined && !NAME.test(to.from)) bad("secret-file from is not valid");
		if (to.type === "github-secret") {
			if (!NAME.test(to.name ?? "")) bad("github-secret needs a name");
			if (mixed && to.from !== undefined && !NAME.test(to.from)) bad("github-secret from is not valid");
			if (!/^[\w.-]+\/[\w.-]+$/.test(to.repo ?? "")) bad("github-secret needs repo as owner/name");
			if (to.environment !== undefined && !/^[\w][\w .-]*$/.test(to.environment)) bad("environment name is not valid");
		}
	}
	if (job.verify !== undefined) {
		let url;
		try {
			url = new URL(job.verify.url);
		} catch {
			bad("verify needs a url");
		}
		const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
		if (url.protocol !== "https:" && !loopback) bad("verify url must use https");
		if (url.username || url.password) bad("verify url must not hold credentials");
		if (job.verify.mode === "md5-form") {
			if (!NAME.test(job.verify.appKeyField ?? "") || !NAME.test(job.verify.appSecretField ?? ""))
				bad("md5-form verify needs appKeyField and appSecretField");
			if (job.verify.accessTokenField !== undefined && !NAME.test(job.verify.accessTokenField))
				bad("md5-form verify accessTokenField is not valid");
		} else if (job.verify.header !== undefined && !/^[A-Za-z0-9-]+$/.test(job.verify.header)) {
			bad("verify header is not valid");
		}
	}
	return job;
}

/** Text from outside that is safe to show: no key, no piece of it, nothing key-shaped. */
export function scrub(value, keyOrKeys) {
	const list = Array.isArray(keyOrKeys)
		? keyOrKeys
		: plain(keyOrKeys)
			? Object.values(keyOrKeys)
			: [keyOrKeys];
	const secrets = list.map((s) => String(s ?? "")).filter(Boolean).sort((a, b) => b.length - a.length);
	let out = String(value ?? "");
	for (const key of secrets) out = out.split(key).join("〈密钥〉");
	return out
		.replace(/[A-Za-z0-9_-]{4,}/g, (piece) => (secrets.some((k) => k.includes(piece)) ? "〈已隐去〉" : piece))
		.replace(/[A-Za-z0-9_\-.]{20,}/g, "〈已隐去〉")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 240);
}

export function looksWrong(key) {
	if (!key) return "没有收到内容。";
	if (/[^\x21-\x7e]/.test(key)) return "里面有空格、换行或不是英文字母、数字、符号的字符，不像一把完整的密钥。";
	if (key.length < 8) return "太短，不像一把完整的密钥。";
	if (key.length > 4096) return "太长，不像一把密钥。";
	return "";
}

function runCommand(command, args, input = "") {
	return new Promise((done) => {
		const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
		let out = "";
		child.stdout.on("data", (data) => (out += data));
		child.stderr.on("data", (data) => (out += data));
		child.on("error", (error) => done({ code: 127, out: error.message }));
		child.on("close", (code) => done({ code, out }));
		child.stdin.on("error", () => undefined);
		child.stdin.end(input);
	});
}

export function computeMd5FormSign(appSecret, params) {
	const raw =
		appSecret +
		Object.keys(params)
			.filter((k) => k !== "sign" && params[k] !== undefined && params[k] !== null)
			.sort()
			.map((k) => `${k}${params[k]}`)
			.join("");
	return createHash("md5").update(raw, "utf8").digest("hex").toLowerCase();
}

/** null when the provider accepts the key(s) (or skipped note when skipIfMissingToken), else error lines. */
async function verify(rule, keyOrFields) {
	if (!rule) return { ok: true, skipped: false, lines: [] };
	const fields = plain(keyOrFields) ? keyOrFields : null;
	const singleKey = fields ? fields[rule.keyField ?? Object.keys(fields)[0]] ?? "" : keyOrFields;
	const secrets = fields ? Object.values(fields) : [singleKey];

	let response;
	let body = "";
	try {
		if (rule.mode === "md5-form") {
			const appKey = fields?.[rule.appKeyField] ?? "";
			const appSecret = fields?.[rule.appSecretField] ?? "";
			const token = rule.accessTokenField ? fields?.[rule.accessTokenField] ?? "" : "";
			if (!appKey || !appSecret) return { ok: false, lines: [`缺少验证所需字段：${rule.appKeyField} / ${rule.appSecretField}`] };
			if (rule.accessTokenField && !token) {
				if (rule.skipIfMissingToken) {
					return { ok: true, skipped: true, lines: ["已校验格式并保存（待换取访问令牌后实连验证）。"] };
				}
				return { ok: false, lines: [`缺少访问令牌字段：${rule.accessTokenField}`] };
			}
			const params = {
				app_key: appKey,
				timestamp: String(Math.floor(Date.now() / 1000)),
				charset: "utf-8",
				version: "2",
				...(token ? { access_token: token } : {}),
				...(rule.extraParams ?? {}),
			};
			if (params.biz !== undefined && typeof params.biz !== "string") params.biz = JSON.stringify(params.biz);
			params.sign = computeMd5FormSign(appSecret, params);
			response = await fetch(rule.url, {
				method: "POST",
				redirect: "error",
				signal: AbortSignal.timeout(60_000),
				headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" },
				body: new URLSearchParams(params).toString(),
			});
		} else {
			response = await fetch(rule.url, {
				method: rule.body === undefined ? "GET" : "POST",
				redirect: "error",
				signal: AbortSignal.timeout(60_000),
				headers: {
					...(rule.body === undefined ? {} : { "Content-Type": "application/json" }),
					[rule.header ?? "Authorization"]: `${rule.prefix ?? "Bearer "}${singleKey}`,
				},
				body: rule.body === undefined ? undefined : JSON.stringify(rule.body),
			});
		}
		body = (await response.text()).slice(0, 65_536);
	} catch (error) {
		return { ok: false, lines: [`连不上对方的服务（${scrub(error?.cause?.code ?? error?.name, secrets)}）。没有保存，稍后再试一次。`] };
	}
	if (response.ok && (!rule.contains || body.includes(rule.contains))) return { ok: true, skipped: false, lines: [] };
	let detail = body;
	try {
		const parsed = JSON.parse(body);
		detail = parsed.error?.message ?? parsed.message ?? parsed.msg ?? parsed.error ?? body;
		if (typeof detail !== "string") detail = JSON.stringify(detail);
	} catch {
		// Not JSON: show the text as it is.
	}
	const said = scrub(detail, secrets);
	return { ok: false, lines: [`对方的服务没有接受这把密钥（${response.status}）。没有保存。`, ...(said ? [`对方的说明：${said}`] : [])] };
}

function upsertEnvLine(before, name, value) {
	if (String(value).includes("'")) throw new Error("key contains a quote");
	const line = `${name}='${value}'`;
	const rows = (before ?? "").replace(/\n+$/, "").split("\n");
	const own = new RegExp(`^\\s*(export\\s+)?${name}\\s*=`);
	const next = rows.filter((row) => !own.test(row));
	const at = rows.findIndex((row) => own.test(row));
	if (at === -1) next.push(line);
	else next.splice(rows.slice(0, at).filter((row) => !own.test(row)).length, 0, (rows[at].match(own)[1] ?? "") + line);
	return `${next.join("\n").replace(/^\n/, "")}\n`;
}

/** The new content of a local file. Everything else in an existing file is kept. */
export function nextContent(to, before, key) {
	if (to.type === "secret-file") return key;
	if (to.type === "json-file") {
		const old = before === null ? {} : JSON.parse(before);
		if (!plain(old)) throw new Error("not a JSON object");
		return `${JSON.stringify({ ...old, ...to.values, [to.field]: key }, null, 2)}\n`;
	}
	return upsertEnvLine(before, to.name, key);
}

export function nextMixedContent(to, before, fields) {
	if (to.type === "secret-file") {
		const src = to.from ?? Object.keys(fields)[0];
		if (!src || !Object.hasOwn(fields, src)) throw new Error(`missing field ${src}`);
		return fields[src];
	}
	if (to.type === "json-file") {
		const old = before === null ? {} : JSON.parse(before);
		if (!plain(old)) throw new Error("not a JSON object");
		if (to.from) {
			if (!Object.hasOwn(fields, to.from)) throw new Error(`missing field ${to.from}`);
			return `${JSON.stringify({ ...old, ...to.values, [to.field]: fields[to.from] }, null, 2)}\n`;
		}
		if (to.field) return `${JSON.stringify({ ...old, ...to.values, [to.field]: { ...(plain(old[to.field]) ? old[to.field] : {}), ...fields } }, null, 2)}\n`;
		return `${JSON.stringify({ ...old, ...to.values, ...fields }, null, 2)}\n`;
	}
	// env-file: single mapped variable OR merge static values + all extracted fields
	if (to.name) {
		const src = to.from ?? to.name;
		if (!Object.hasOwn(fields, src)) throw new Error(`missing field ${src}`);
		return upsertEnvLine(before, to.name, fields[src]);
	}
	let doc = before ?? "";
	const merged = { ...(to.values ?? {}), ...fields };
	for (const [k, v] of Object.entries(merged)) {
		if (!NAME.test(k)) throw new Error(`invalid env name ${k}`);
		doc = upsertEnvLine(doc, k, String(v));
	}
	return doc;
}

async function atomicWritePrivate(file, content, mode = 0o600) {
	await mkdir(dirname(file), { recursive: true, mode: 0o700 });
	await chmod(dirname(file), 0o700).catch(() => undefined);
	const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		await writeFile(temp, content, { flag: "wx", mode });
		await chmod(temp, mode);
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
	if ((await readFile(file, "utf8")) !== content) throw new Error("read back differs");
}

async function saveLocal(to, keyOrFields, mixed = false) {
	let file = expand(to.path);
	await outsideGit(dirname(file));
	let before = null;
	try {
		if ((await lstat(file)).isSymbolicLink()) {
			file = await realpath(file);
			await outsideGit(dirname(file));
		}
		before = await readFile(file, "utf8");
	} catch (error) {
		if (error.code !== "ENOENT") throw error;
	}
	const next = mixed ? nextMixedContent(to, before, keyOrFields) : nextContent(to, before, keyOrFields);
	await atomicWritePrivate(file, next, 0o600);
	return before === null ? "已新建" : "已更新";
}

async function saveRedactedOut(redactedPath, fields, redactedText, run) {
	assertZeroLeak(fields, redactedText);
	const file = expand(redactedPath);
	// Never overwrite a Git-tracked source file.
	const tracked = await run("git", ["-C", dirname(file), "ls-files", "--error-unmatch", basename(file)]);
	if (tracked.code === 0) throw new Error("redactedOut cannot overwrite a Git-tracked file");
	await mkdir(dirname(file), { recursive: true });
	const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		await writeFile(temp, redactedText.endsWith("\n") ? redactedText : `${redactedText}\n`, { flag: "wx", mode: 0o644 });
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
	return "已保存脱敏正文";
}

export const describe = (to) =>
	local(to)
		? `这台电脑：${to.path}${to.name ? `（${to.name}）` : to.field ? `（${to.field}）` : ""}`
		: `GitHub 密钥：${to.repo}${to.environment ? `（环境 ${to.environment}）` : ""} 的 ${to.name}`;

async function saveOne(to, keyOrFields, run, mixed = false) {
	if (local(to)) return saveLocal(to, keyOrFields, mixed);
	const val = mixed ? keyOrFields[to.from ?? to.name] : keyOrFields;
	if (!val) throw new Error(`missing field ${to.from ?? to.name}`);
	const args = ["secret", "set", to.name, "--repo", to.repo, ...(to.environment ? ["--env", to.environment] : [])];
	const result = await run("gh", args, val);
	if (result.code !== 0) throw new Error(scrub(result.out, val) || `gh ${result.code}`);
	return "已保存";
}

async function rights(job, run) {
	for (const to of job.saveTo.filter((place) => !local(place))) {
		const result = await run("gh", ["api", `repos/${to.repo}`, "--jq", ".permissions.push"]);
		if (result.code !== 0 || result.out.trim() !== "true") return `GitHub 登录不可用，或对 ${to.repo} 没有写权限。`;
	}
	return "";
}

function pageHtmlClassic(job, nonce, until) {
	const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	const places = job.saveTo
		.map(
			(to, i) =>
				`<label class="place"><input type="checkbox" name="to" value="${i}"${to.off ? "" : " checked"}> <span>${escape(describe(to))}</span></label>`,
		)
		.join("");
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>密钥交接</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--ink:#1c2430;--soft:#5b6676;--line:#cfd6df;--paper:#f6f7f9;--card:#fff;--go:#1f5fd0;--on:#fff;--good:#17694a;--bad:#a3321f}
@media(prefers-color-scheme:dark){:root{--ink:#e6eaf0;--soft:#9aa6b6;--line:#3a4452;--paper:#14181e;--card:#1b2129;--go:#7fb0ff;--on:#0d1420;--good:#6fd0a8;--bad:#ff9c88}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.65 system-ui,"PingFang SC",sans-serif}
main{max-width:620px;margin:0 auto;padding:40px 20px}h1{margin:0 0 8px;font-size:26px;line-height:1.3}
form{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:20px;margin:20px 0}
form>label,legend{font-weight:600}fieldset{border:0;margin:18px 0;padding:0}.place{display:flex;gap:8px;margin-top:6px;overflow-wrap:anywhere}.place span{min-width:0}
#key{width:100%;margin-top:8px;padding:11px 12px;font:inherit;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:8px}
button{padding:11px 18px;font:inherit;font-weight:600;color:var(--on);background:var(--go);border:0;border-radius:8px;cursor:pointer}button:disabled{opacity:.55}
:focus-visible{outline:3px solid var(--go);outline-offset:2px}ul{list-style:none;padding:0}li{padding:6px 0 6px 14px;margin-bottom:6px;border-left:3px solid var(--line);overflow-wrap:anywhere}
.good{border-color:var(--good);color:var(--good)}.bad{border-color:var(--bad);color:var(--bad)}small{color:var(--soft)}
</style></head><body><main><h1>${escape(job.title)}</h1><p>${escape(job.note ?? "")}</p>
<form id="form" autocomplete="off"><label for="key">密钥</label><input id="key" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="在这里粘贴">
<fieldset><legend>保存到</legend>${places}</fieldset><button id="send">${job.verify ? "验证并保存" : "保存"}</button></form>
<ul id="log" aria-live="polite"></ul>
<p><small>密钥只在这台电脑里传给${job.verify ? `对方的服务（${escape(new URL(job.verify.url).hostname)}）和` : ""}上面勾选的位置，不显示，不进入对话。这一页在 ${escape(until.toLocaleString("zh-CN", { hour12: false }))} 前有效（本机时间）。</small></p></main>
<script nonce="${nonce}">
const $=(id)=>document.getElementById(id);
const add=(line,kind)=>{const li=document.createElement('li');li.textContent=line;li.className=kind||'';$('log').append(li)};
$('form').addEventListener('submit',async(event)=>{
event.preventDefault();
const to=[...document.querySelectorAll('[name=to]:checked')].map((box)=>Number(box.value));
const body=JSON.stringify({key:$('key').value,to});
$('key').value='';$('log').replaceChildren();$('send').disabled=true;add('请稍等，最多一分钟……');
let result;
try{result=await(await fetch(location.pathname+'key',{method:'POST',headers:{'Content-Type':'application/json'},body})).json()}
catch{result={lines:[{ok:false,text:'这一页已经失效，请让对方重新打开交接页。'}],over:true}}
$('log').replaceChildren();
for(const line of result.lines)add(line.text,line.ok?'good':'bad');
if(result.done){$('form').hidden=true;add('完成，可以关掉这一页。')}
else if(!result.over){$('send').disabled=false;$('key').focus()}
});
$('key').focus();
</script></body></html>`;
}

function pageHtmlMixed(job, nonce, until) {
	const escape = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
	const places = job.saveTo
		.map(
			(to, i) =>
				`<label class="place"><input type="checkbox" name="to" value="${i}"${to.off ? "" : " checked"}> <span>${escape(describe(to))}</span></label>`,
		)
		.join("");
	return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>混合文本安全拆分交接</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;--ink:#1c2430;--soft:#5b6676;--line:#cfd6df;--paper:#f6f7f9;--card:#fff;--go:#1f5fd0;--on:#fff;--good:#17694a;--bad:#a3321f;--chip:#e9eff7}
@media(prefers-color-scheme:dark){:root{--ink:#e6eaf0;--soft:#9aa6b6;--line:#3a4452;--paper:#14181e;--card:#1b2129;--go:#7fb0ff;--on:#0d1420;--good:#6fd0a8;--bad:#ff9c88;--chip:#263242}}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;background:var(--paper);color:var(--ink);font:15px/1.6 system-ui,"PingFang SC",sans-serif}
main{max-width:960px;margin:0 auto;padding:32px 20px}h1{margin:0 0 8px;font-size:24px;line-height:1.3}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:18px;margin:16px 0}
textarea{width:100%;margin-top:6px;padding:10px 12px;font:13.5px/1.5 ui-monospace,Menlo,monospace;color:inherit;background:var(--paper);border:1px solid var(--line);border-radius:8px;min-height:170px}
textarea.masked{-webkit-text-security:disc}
.row{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-top:10px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:14px}
@media(max-width:760px){.grid{grid-template-columns:1fr}}
.chip{display:inline-flex;align-items:center;gap:6px;padding:5px 10px;margin:4px 6px 0 0;border-radius:999px;background:var(--chip);font-size:12.5px}
.chip button{background:none;border:0;color:var(--bad);padding:0 2px;font-size:12px;cursor:pointer}
pre{margin:0;white-space:pre-wrap;word-break:break-word;font:12.5px/1.5 ui-monospace,Menlo,monospace;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:10px;min-height:120px}
input[type=text]{padding:7px 10px;border-radius:8px;border:1px solid var(--line);background:var(--paper);color:inherit;font:inherit;width:180px}
fieldset{border:0;margin:14px 0 10px;padding:0}.place{display:flex;gap:8px;margin-top:6px;overflow-wrap:anywhere}
.primary{padding:10px 18px;font:inherit;font-weight:600;color:var(--on);background:var(--go);border:0;border-radius:8px;cursor:pointer}
.soft{padding:7px 14px;font:inherit;font-size:13px;font-weight:600;color:var(--ink);background:var(--chip);border:1px solid var(--line);border-radius:8px;cursor:pointer}
button:disabled{opacity:.55}
ul{list-style:none;padding:0}li{padding:6px 0 6px 14px;margin-bottom:6px;border-left:3px solid var(--line);overflow-wrap:anywhere}
.good{border-color:var(--good);color:var(--good)}.bad{border-color:var(--bad);color:var(--bad)}small{color:var(--soft)}
</style></head><body><main><h1>${escape(job.title)}</h1><p>${escape(job.note ?? "")}</p>
<form id="form" class="card" autocomplete="off">
<label for="raw"><strong>直接粘贴整段中英文混合文本</strong>（支持跨行、空行标签配对与备注说明）</label>
<textarea id="raw" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="APP Key&#10;&#10;在这里粘贴&#10;APP Secret&#10;在这里粘贴"></textarea>
<div class="row">
<input id="markName" type="text" placeholder="变量名（可自动推断）">
<button id="markBtn" class="soft" type="button">标为机密</button>
<label style="font-size:13px;display:inline-flex;gap:5px;align-items:center;cursor:pointer"><input id="maskChk" type="checkbox"> 遮挡输入内容</label>
</div>
<div class="grid" style="margin-top:14px">
<div><strong>已识别金库字段（仅显示长度与指纹）</strong><div id="chips" style="margin-top:6px"><small>粘贴文本后自动识别…</small></div></div>
<div><strong>脱敏正文实时预览（写入脱敏文档）</strong><pre id="preview">（等待输入）</pre></div>
</div>
<fieldset><legend><strong>保存到</strong></legend>${places}${job.redactedOut ? `<div class="place"><small>脱敏说明输出：${escape(job.redactedOut)}</small></div>` : ""}</fieldset>
<button id="send" class="primary">${job.verify ? "验证并安全拆分保存" : "安全拆分并保存"}</button>
</form>
<ul id="log" aria-live="polite"></ul>
<p><small>所有秘密仅在本机内存拆分后写入上面勾选的 0600 文件，不显示明文、不进入对话。有效期至 ${escape(until.toLocaleString("zh-CN", { hour12: false }))}。</small></p></main>
<script nonce="${nonce}">
const $=(id)=>document.getElementById(id);
const add=(line,kind)=>{const li=document.createElement('li');li.textContent=line;li.className=kind||'';$('log').append(li)};
let manualSpans=[];
let unmarkedValues=[];
const itemValues=new Map();
let timer=null;
$('maskChk').addEventListener('change',()=>{$('raw').classList.toggle('masked',$('maskChk').checked)});
async function postJson(ep,payload){
const r=await fetch(location.pathname+ep,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
return r.json();
}
async function refresh(){
const raw=$('raw').value;
if(!raw){$('chips').innerHTML='<small>粘贴文本后自动识别…</small>';$('preview').textContent='（等待输入）';return}
try{
const data=await postJson('preview',{rawText:raw,manualSpans,unmarkedValues});
if(data.items){
itemValues.clear();
$('chips').replaceChildren();
if(!data.items.length){$('chips').innerHTML='<small>暂未识别出凭据，可用鼠标选中后点「标为机密」。</small>'}
for(const it of data.items){
const div=document.createElement('span');div.className='chip';
const lbl=document.createElement('span');lbl.textContent=it.name+'（'+it.length+'位 · '+it.fingerprint+' · '+it.source+'）';
const btn=document.createElement('button');btn.type='button';btn.textContent='取消机密';
btn.addEventListener('click',async()=>{
await postJson('unmark',{fingerprint:it.fingerprint});
unmarkedValues.push(it.fingerprint);
manualSpans=manualSpans.filter((m)=>m.fp!==it.fingerprint);
refresh();
});
div.append(lbl,btn);$('chips').append(div);
}
$('preview').textContent=data.redactedText||'';
}
}catch{}
}
$('raw').addEventListener('input',()=>{clearTimeout(timer);timer=setTimeout(refresh,140)});
$('raw').addEventListener('select',async()=>{
const ta=$('raw');const start=ta.selectionStart;if(start===ta.selectionEnd)return;
try{const d=await postJson('infer',{rawText:ta.value,start});if(d.suggestedName)$('markName').placeholder=d.suggestedName}catch{}
});
$('markBtn').addEventListener('click',async()=>{
const ta=$('raw');const val=ta.value.slice(ta.selectionStart,ta.selectionEnd).trim();
if(!val){alert('请先在文本框内用鼠标选中需要标为机密的文字');return}
const custom=$('markName').value.trim();
manualSpans.push({start:ta.selectionStart,end:ta.selectionEnd,value:val,name:custom});
$('markName').value='';
refresh();
});
$('form').addEventListener('submit',async(event)=>{
event.preventDefault();
const to=[...document.querySelectorAll('[name=to]:checked')].map((box)=>Number(box.value));
const body={rawText:$('raw').value,manualSpans,unmarkedValues,to};
$('raw').value='';manualSpans=[];unmarkedValues=[];$('log').replaceChildren();$('send').disabled=true;add('请稍等，正在拆分并验证……');
let result;
try{result=await postJson('key',body)}
catch{result={lines:[{ok:false,text:'这一页已经失效，请重新打开交接页。'}],over:true}}
$('log').replaceChildren();
for(const line of result.lines)add(line.text,line.ok?'good':'bad');
if(result.done){$('form').hidden=true;add('完成，可以关掉这一页。')}
else if(!result.over){$('send').disabled=false;$('raw').focus()}
});
$('raw').focus();
</script></body></html>`;
}

async function readBody(request, maxBytes = 16_384) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > maxBytes) return null;
		chunks.push(chunk);
	}
	try {
		const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		return plain(value) ? value : null;
	} catch {
		return null;
	}
}

/** Resolves with { done, saved: [index…] } when the page is finished or expires. */
export function servePage({ job, run = runCommand, say = () => {}, minutes = 60, onReady }) {
	validateJob(job);
	const mixed = isMixedJob(job);
	const parseOpts = {
		fields: job.fields,
		envPrefix: job.envPrefix ?? "",
		publicTokens: job.publicTokens ?? [],
		placeholderPrefix: job.placeholderPrefix ?? "REDACTED",
	};

	const fpToValue = new Map();
	const expandUnmarked = (rawText, list) => {
		const out = [];
		for (const x of Array.isArray(list) ? list : []) {
			if (fpToValue.has(x)) out.push(fpToValue.get(x));
			else if (typeof x === "string" && x.trim()) out.push(x.trim());
		}
		return out;
	};

	return new Promise((finish, fail) => {
		const token = randomBytes(18).toString("hex");
		const nonce = randomBytes(12).toString("base64");
		const until = new Date(Date.now() + minutes * 60_000);
		const saved = new Set();
		let origin = "";
		let attempts = 0;
		let busy = false;
		let over = false;
		const send = (response, status, type, body = "") =>
			new Promise((done) => {
				response.writeHead(status, {
					"Content-Type": `${type}; charset=utf-8`,
					"Cache-Control": "no-store",
					Connection: "close",
					"X-Content-Type-Options": "nosniff",
					"Referrer-Policy": "no-referrer",
					"Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
				});
				response.end(body, done);
			});
		const close = (done) => {
			if (over) return;
			over = true;
			clearTimeout(timer);
			process.off("SIGINT", stop);
			process.off("SIGTERM", stop);
			server.close(() => finish({ done, saved: [...saved].sort() }));
			setTimeout(() => server.closeAllConnections(), 1_000).unref();
		};
		const stop = () => close(false);

		async function acceptClassic(body) {
			const lines = [];
			const tell = (ok, line) => {
				lines.push({ ok, text: line });
				say(line);
			};
			const wanted = [...new Set(Array.isArray(body.to) ? body.to : [])];
			const key = String(body.key ?? "").trim();
			const wrong = looksWrong(key);
			if (wrong) tell(false, `${wrong}没有保存。`);
			else if (!wanted.length || !wanted.every((i) => Number.isInteger(i) && job.saveTo[i]))
				tell(false, "没有选保存的位置。没有保存。");
			else {
				say(`已收到（长度 ${key.length}，指纹 ${createHash("sha256").update(key).digest("hex").slice(0, 8)}）。`);
				const check = await verify(job.verify, key);
				if (!check.ok) for (const line of check.lines) tell(false, line);
				else {
					if (job.verify) tell(true, "对方的服务接受了这把密钥。");
					let failed = false;
					for (const i of wanted) {
						try {
							const how = await saveOne(job.saveTo[i], key, run, false);
							saved.add(i);
							tell(true, `${how} — ${describe(job.saveTo[i])}`);
						} catch (error) {
							failed = true;
							tell(false, `没能保存 — ${describe(job.saveTo[i])}（${scrub(error.message, key)}）`);
						}
					}
					if (!failed) return { done: true, lines };
				}
			}
			attempts += 1;
			if (attempts >= 8) tell(false, "已经试了 8 次，这一页关闭了。");
			return { done: false, over: attempts >= 8, lines };
		}

		async function acceptMixed(body) {
			const lines = [];
			const tell = (ok, line) => {
				lines.push({ ok, text: line });
				say(line);
			};
			const wanted = [...new Set(Array.isArray(body.to) ? body.to : [])];
			const rawText = String(body.rawText ?? "");
			const parsed = parseMixedText(rawText, {
				...parseOpts,
				manualSpans: Array.isArray(body.manualSpans) ? body.manualSpans : [],
				unmarkedValues: expandUnmarked(rawText, body.unmarkedValues),
			});
			const missingReq = (job.fields ?? []).filter((f) => f.required && !Object.hasOwn(parsed.fields, f.name)).map((f) => f.name);
			if (!parsed.items.length) tell(false, "没有识别到任何凭据。没有保存。");
			else if (missingReq.length) tell(false, `缺少必填字段：${missingReq.join("、")}。没有保存。`);
			else if (!wanted.length || !wanted.every((i) => Number.isInteger(i) && job.saveTo[i]))
				tell(false, "没有选保存的位置。没有保存。");
			else {
				say(`已识别 ${parsed.items.length} 项（${parsed.items.map((x) => `${x.name}:${x.length}:${x.fingerprint}`).join(", ")}）。`);
				const check = await verify(job.verify, parsed.fields);
				if (!check.ok) for (const line of check.lines) tell(false, line);
				else {
					if (job.verify) tell(true, check.skipped ? check.lines[0] : "对方的服务接受了这组凭据。");
					let failed = false;
					for (const i of wanted) {
						try {
							const how = await saveOne(job.saveTo[i], parsed.fields, run, true);
							saved.add(i);
							tell(true, `${how} — ${describe(job.saveTo[i])}`);
						} catch (error) {
							failed = true;
							tell(false, `没能保存 — ${describe(job.saveTo[i])}（${scrub(error.message, parsed.fields)}）`);
						}
					}
					if (!failed && job.redactedOut) {
						try {
							const how = await saveRedactedOut(job.redactedOut, parsed.fields, parsed.redactedText, run);
							tell(true, `${how} — ${job.redactedOut}`);
						} catch (error) {
							failed = true;
							tell(false, `没能保存脱敏正文 — ${job.redactedOut}（${scrub(error.message, parsed.fields)}）`);
						}
					}
					if (!failed) return { done: true, lines };
				}
			}
			attempts += 1;
			if (attempts >= 8) tell(false, "已经试了 8 次，这一页关闭了。");
			return { done: false, over: attempts >= 8, lines };
		}

		const server = createServer(async (request, response) => {
			try {
				if (request.headers.host !== origin.slice("http://".length)) return await send(response, 403, "text/plain");
				if (request.method === "GET" && request.url === `/${token}/`)
					return await send(response, 200, "text/html", mixed ? pageHtmlMixed(job, nonce, until) : pageHtmlClassic(job, nonce, until));
				if (request.method !== "POST") return await send(response, 404, "text/plain");
				if (request.headers.origin !== origin || !/^application\/json\b/.test(request.headers["content-type"] ?? ""))
					return await send(response, 403, "text/plain");

				if (mixed && request.url === `/${token}/preview`) {
					const body = await readBody(request, 262_144);
					if (!body) return await send(response, 400, "text/plain");
					const parsed = parseMixedText(body.rawText ?? "", {
						...parseOpts,
						manualSpans: Array.isArray(body.manualSpans) ? body.manualSpans : [],
						unmarkedValues: expandUnmarked(body.rawText ?? "", body.unmarkedValues),
					});
					for (const [k, v] of Object.entries(parsed.fields)) {
						fpToValue.set(createHash("sha256").update(v).digest("hex").slice(0, 8), v);
					}
					return await send(response, 200, "application/json", JSON.stringify({ items: parsed.items, redactedText: parsed.redactedText }));
				}
				if (mixed && request.url === `/${token}/infer`) {
					const body = await readBody(request, 262_144);
					if (!body) return await send(response, 400, "text/plain");
					const suggestedName = inferFieldNameBefore(String(body.rawText ?? ""), Number(body.start ?? 0), parseOpts);
					return await send(response, 200, "application/json", JSON.stringify({ suggestedName }));
				}
				if (mixed && request.url === `/${token}/unmark`) {
					return await send(response, 200, "application/json", JSON.stringify({ ok: true }));
				}
				if (request.url !== `/${token}/key`) return await send(response, 404, "text/plain");
				const body = await readBody(request, mixed ? 262_144 : 16_384);
				if (!body || busy || over) return await send(response, body ? 409 : 400, "text/plain");
				busy = true;
				try {
					const result = mixed ? await acceptMixed(body) : await acceptClassic(body);
					await send(response, 200, "application/json", JSON.stringify(result));
					if (result.done || result.over) close(result.done);
				} finally {
					busy = false;
				}
			} catch {
				response.destroy();
			}
		});
		const timer = setTimeout(stop, minutes * 60_000);
		process.once("SIGINT", stop);
		process.once("SIGTERM", stop);
		server.on("error", fail);
		server.listen(0, "127.0.0.1", () => {
			origin = `http://127.0.0.1:${server.address().port}`;
			onReady?.(`${origin}/${token}/`, until);
		});
	});
}

async function main(args) {
	const o = {};
	for (let i = 0; i < args.length; i += 2) {
		const name = args[i]?.replace(/^--/, "");
		if (!["job", "minutes", "open", "check"].includes(name) || !args[i + 1]) throw new Error("Options: --job FILE [--minutes N] [--open true] [--check true]");
		o[name] = args[i + 1];
	}
	if (!o.job) throw new Error("--job FILE is required");
	const minutes = Number(o.minutes ?? 60);
	if (!(minutes >= 1 && minutes <= 1440)) throw new Error("--minutes must be 1 to 1440");
	const job = validateJob(JSON.parse(await readFile(o.job, "utf8")));
	for (const to of job.saveTo.filter(local)) await outsideGit(dirname(expand(to.path)));
	const missing = await rights(job, runCommand);
	if (missing) throw new Error(missing);
	if (o.check === "true") {
		console.log("可以交接：");
		for (const to of job.saveTo) console.log(`- ${describe(to)}`);
		if (job.redactedOut) console.log(`- 脱敏正文：${job.redactedOut}`);
		return;
	}
	const result = await servePage({
		job,
		minutes,
		say: (line) => console.log(line),
		onReady: (url, until) => {
			console.log(`交接页：${url}`);
			console.log(`有效到 ${until.toLocaleString("zh-CN", { hour12: false })}（本机时间）。`);
			if (o.open === "true") {
				const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
				spawn(opener, [url], { stdio: "ignore", detached: true }).on("error", () => undefined).unref();
			}
		},
	});
	console.log(result.done ? "结果：全部保存完成。" : `结果：没有完成。已保存 ${result.saved.length} 处。`);
	if (!result.done) process.exitCode = 5;
}
if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href)
	main(process.argv.slice(2)).catch((error) => {
		console.error(scrub(error.message, ""));
		process.exitCode = 1;
	});
