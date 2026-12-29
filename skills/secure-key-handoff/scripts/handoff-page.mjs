#!/usr/bin/env node
// Hand-over page for someone sitting at this computer. The key is pasted once;
// this program checks it with the provider, then saves it to the places the job
// file names: private files on this computer and/or GitHub secrets.
// The key is never printed, never put in arguments and never written to a log.
//
//   node handoff-page.mjs --job job.json [--minutes 60] [--open true]
//   node handoff-page.mjs --job job.json --check true    asks for no key
//
// The job file holds no secret. Format: references/local-page.md.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, lstat, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { outsideGit } from "./handoff.mjs";

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TYPES = ["json-file", "env-file", "secret-file", "github-secret"];
const plain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const text = (v, max = 200) => typeof v === "string" && v.trim() !== "" && v.length <= max;
const local = (to) => to.type !== "github-secret";
const expand = (path) => resolve(path.replace(/^~(?=[\\/])/, homedir()));

export function validateJob(job) {
	const bad = (why) => {
		throw new Error(`Job file: ${why}`);
	};
	if (!plain(job) || !text(job.title)) bad("title is required");
	if (!Array.isArray(job.saveTo) || !job.saveTo.length) bad("saveTo needs at least one place");
	for (const to of job.saveTo) {
		if (!plain(to) || !TYPES.includes(to.type)) bad(`saveTo type must be one of ${TYPES.join(", ")}`);
		if (local(to) && !text(to.path, 1000)) bad(`${to.type} needs a path`);
		if (to.type === "json-file" && (!NAME.test(to.field ?? "") || (to.values !== undefined && !plain(to.values))))
			bad("json-file needs a field, and values must be an object");
		if (["env-file", "github-secret"].includes(to.type) && !NAME.test(to.name ?? "")) bad(`${to.type} needs a name`);
		if (to.type === "github-secret") {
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
		if (job.verify.header !== undefined && !/^[A-Za-z0-9-]+$/.test(job.verify.header)) bad("verify header is not valid");
	}
	return job;
}

/** Text from outside that is safe to show: no key, no piece of it, nothing key-shaped. */
export function scrub(value, key) {
	return String(value ?? "")
		.split(key || "\0")
		.join("〈密钥〉")
		.replace(/[A-Za-z0-9_-]{4,}/g, (piece) => (key?.includes(piece) ? "〈已隐去〉" : piece))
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

/** null when the provider accepts the key, else the lines to show. */
async function verify(rule, key) {
	if (!rule) return null;
	let response;
	let body = "";
	try {
		response = await fetch(rule.url, {
			method: rule.body === undefined ? "GET" : "POST",
			redirect: "error",
			signal: AbortSignal.timeout(60_000),
			headers: {
				...(rule.body === undefined ? {} : { "Content-Type": "application/json" }),
				[rule.header ?? "Authorization"]: `${rule.prefix ?? "Bearer "}${key}`,
			},
			body: rule.body === undefined ? undefined : JSON.stringify(rule.body),
		});
		body = (await response.text()).slice(0, 65_536);
	} catch (error) {
		return [`连不上对方的服务（${scrub(error?.cause?.code ?? error?.name, key)}）。没有保存，稍后再试一次。`];
	}
	if (response.ok && (!rule.contains || body.includes(rule.contains))) return null;
	let detail = body;
	try {
		const parsed = JSON.parse(body);
		detail = parsed.error?.message ?? parsed.message ?? parsed.msg ?? parsed.error ?? body;
		if (typeof detail !== "string") detail = JSON.stringify(detail);
	} catch {
		// Not JSON: show the text as it is.
	}
	const said = scrub(detail, key);
	return [`对方的服务没有接受这把密钥（${response.status}）。没有保存。`, ...(said ? [`对方的说明：${said}`] : [])];
}

/** The new content of a local file. Everything else in an existing file is kept. */
export function nextContent(to, before, key) {
	if (to.type === "secret-file") return key;
	if (to.type === "json-file") {
		const old = before === null ? {} : JSON.parse(before);
		if (!plain(old)) throw new Error("not a JSON object");
		return `${JSON.stringify({ ...old, ...to.values, [to.field]: key }, null, 2)}\n`;
	}
	const line = `${to.name}='${key}'`;
	if (key.includes("'")) throw new Error("key contains a quote");
	const rows = (before ?? "").replace(/\n+$/, "").split("\n");
	const own = new RegExp(`^\\s*(export\\s+)?${to.name}\\s*=`);
	const next = rows.filter((row) => !own.test(row));
	const at = rows.findIndex((row) => own.test(row));
	if (at === -1) next.push(line);
	else next.splice(rows.slice(0, at).filter((row) => !own.test(row)).length, 0, (rows[at].match(own)[1] ?? "") + line);
	return `${next.join("\n").replace(/^\n/, "")}\n`;
}

async function saveLocal(to, key) {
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
	const next = nextContent(to, before, key);
	const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString("hex")}.tmp`);
	try {
		await writeFile(temp, next, { flag: "wx", mode: 0o600 });
		await chmod(temp, 0o600);
		await rename(temp, file);
	} finally {
		await rm(temp, { force: true });
	}
	if ((await readFile(file, "utf8")) !== next) throw new Error("read back differs");
	return before === null ? "已新建" : "已更新";
}

export const describe = (to) =>
	local(to)
		? `这台电脑：${to.path}`
		: `GitHub 密钥：${to.repo}${to.environment ? `（环境 ${to.environment}）` : ""} 的 ${to.name}`;

async function saveOne(to, key, run) {
	if (local(to)) return saveLocal(to, key);
	const args = ["secret", "set", to.name, "--repo", to.repo, ...(to.environment ? ["--env", to.environment] : [])];
	const result = await run("gh", args, key);
	if (result.code !== 0) throw new Error(scrub(result.out, key) || `gh ${result.code}`);
	return "已保存";
}

async function rights(job, run) {
	for (const to of job.saveTo.filter((place) => !local(place))) {
		const result = await run("gh", ["api", `repos/${to.repo}`, "--jq", ".permissions.push"]);
		if (result.code !== 0 || result.out.trim() !== "true") return `GitHub 登录不可用，或对 ${to.repo} 没有写权限。`;
	}
	return "";
}

function pageHtml(job, nonce, until) {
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

async function readBody(request) {
	const chunks = [];
	let size = 0;
	for await (const chunk of request) {
		size += chunk.length;
		if (size > 16_384) return null;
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

		async function accept(body) {
			const lines = [];
			const tell = (ok, line) => {
				lines.push({ ok, text: line });
				say(line);
			};
			const wanted = [...new Set(Array.isArray(body.to) ? body.to : [])];
			// Terminals and some clipboards add blanks around a pasted value.
			const key = String(body.key ?? "").trim();
			const wrong = looksWrong(key);
			if (wrong) tell(false, `${wrong}没有保存。`);
			else if (!wanted.length || !wanted.every((i) => Number.isInteger(i) && job.saveTo[i]))
				tell(false, "没有选保存的位置。没有保存。");
			else {
				say(`已收到（长度 ${key.length}，指纹 ${createHash("sha256").update(key).digest("hex").slice(0, 8)}）。`);
				const refused = await verify(job.verify, key);
				if (refused) for (const line of refused) tell(false, line);
				else {
					if (job.verify) tell(true, "对方的服务接受了这把密钥。");
					let failed = false;
					for (const i of wanted) {
						try {
							const how = await saveOne(job.saveTo[i], key, run);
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

		const server = createServer(async (request, response) => {
			try {
				if (request.headers.host !== origin.slice("http://".length)) return await send(response, 403, "text/plain");
				if (request.method === "GET" && request.url === `/${token}/`)
					return await send(response, 200, "text/html", pageHtml(job, nonce, until));
				if (request.method !== "POST" || request.url !== `/${token}/key`) return await send(response, 404, "text/plain");
				if (request.headers.origin !== origin || !/^application\/json\b/.test(request.headers["content-type"] ?? ""))
					return await send(response, 403, "text/plain");
				const body = await readBody(request);
				if (!body || busy || over) return await send(response, body ? 409 : 400, "text/plain");
				busy = true;
				try {
					const result = await accept(body);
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
