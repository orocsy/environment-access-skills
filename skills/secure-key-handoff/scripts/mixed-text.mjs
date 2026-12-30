// Pure Node 22+ zero-dependency mixed-text credential parser & redactor.
// Supports cross-line and blank-line-separated standalone labels (`APP Key\n\n<val>`),
// inline key/value/JSON/Markdown-table pairs, free-text fallback token detection,
// manual selection spans with preceding-label name inference, and fail-closed
// zero-leak redaction.
import { createHash } from "node:crypto";

const SAFE_URL_RE = /^https?:\/\/[^\s?]+$/i;
const DATE_RE = /^20\d{2}[-/.]\d{1,2}[-/.]\d{1,2}$/;
const VERSION_RE = /^v?\d+(?:\.\d+){1,3}$/i;
const VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const BUILTIN_FIELD_DEFS = [
	{ suffix: "APP_SECRET", minLen: 6, aliases: ["app secret", "app_secret", "app-secret", "appsecret", "应用密钥", "签名密钥", "私密密钥", "client secret", "client_secret", "client-secret", "secret key", "secret_key"] },
	{ suffix: "APP_KEY", minLen: 6, aliases: ["app key", "app_key", "app-key", "appkey", "应用key", "应用的key", "应用id", "app id", "app_id", "client id", "client_id", "client-id"] },
	{ suffix: "REFRESH_TOKEN", minLen: 6, aliases: ["refresh token", "refresh_token", "refresh-token", "refreshtoken", "刷新令牌", "刷新token"] },
	{ suffix: "ACCESS_TOKEN", minLen: 6, aliases: ["access token", "access_token", "access-token", "accesstoken", "访问令牌", "授权令牌", "授权码", "授权token"] },
	{ suffix: "WEBHOOK_SECRET", minLen: 6, aliases: ["webhook secret", "webhook_secret", "webhook-secret", "signing secret", "signing_secret", "回调密钥", "签名secret"] },
	{ suffix: "PARTNER_ID", minLen: 4, aliases: ["partner id", "partner_id", "partner-id", "partnerid", "合作方编号", "商家编号", "公司编号", "co id", "co_id"] },
	{ suffix: "API_KEY", minLen: 6, aliases: ["api key", "api_key", "api-key", "apikey", "private key", "private_key", "secret", "token", "password", "passwd", "密码", "口令"] },
];

function sanitizeName(raw, fallback) {
	const cleaned = String(raw ?? "")
		.trim()
		.replace(/[^A-Za-z0-9_]+/g, "_")
		.replace(/^_+|_+$/g, "")
		.toUpperCase();
	if (!cleaned) return fallback;
	return /^\d/.test(cleaned) ? `KEY_${cleaned}` : cleaned.slice(0, 64);
}

function escapeRegExp(s) {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeLabel(s) {
	return String(s ?? "")
		.trim()
		.replace(/^\s*(?:[-*•]|\d+[.)、])\s*/, "")
		.replace(/^["'`【（([]+\s*/, "")
		.replace(/\s*["'`】）)\]]*[:=：]?\s*$/, "")
		.replace(/\s+/g, " ")
		.trim();
}

function normalizeValue(raw) {
	let v = String(raw ?? "").trim();
	if (v.length >= 2 && ((v[0] === '"' && v.at(-1) === '"') || (v[0] === "'" && v.at(-1) === "'") || (v[0] === "`" && v.at(-1) === "`"))) {
		v = v.slice(1, -1).trim();
	}
	v = v.replace(/[,;，；。)`】）]+$/, "").trim();
	return v;
}

function buildRules(options = {}) {
	const prefix = typeof options.envPrefix === "string" ? options.envPrefix.trim() : "";
	const rules = [];
	if (Array.isArray(options.fields)) {
		for (const f of options.fields) {
			if (!f || !VAR_NAME_RE.test(f.name ?? "")) continue;
			const rawAliases = [f.name, f.name.replace(/_/g, " "), f.label, ...(Array.isArray(f.aliases) ? f.aliases : [])]
				.filter((x) => typeof x === "string" && x.trim() !== "")
				.map((x) => x.trim());
			const uniq = [...new Set(rawAliases)].sort((a, b) => b.length - a.length);
			rules.push({ name: f.name, minLen: f.minLen ?? 4, aliases: uniq, required: Boolean(f.required) });
		}
	}
	for (const d of BUILTIN_FIELD_DEFS) {
		const name = `${prefix}${d.suffix}`;
		if (rules.some((r) => r.name === name)) continue;
		const uniq = [...new Set([...d.aliases, name, d.suffix.replace(/_/g, " ")])].sort((a, b) => b.length - a.length);
		rules.push({ name, minLen: d.minLen, aliases: uniq, required: false });
	}
	return rules;
}

function matchStandaloneLabel(line, rules) {
	const clean = normalizeLabel(line);
	if (!clean) return null;
	const low = clean.toLowerCase();
	for (const r of rules) {
		for (const alias of r.aliases) {
			const alow = alias.toLowerCase();
			if (low === alow) return r;
		}
	}
	return null;
}

function matchInlinePair(line, rules) {
	const out = [];
	// Markdown table row: | Label | value |
	const md = line.match(/^\s*\|\s*([^|]+?)\s*\|\s*`?([^|`]+?)`?\s*\|/);
	if (md) {
		const r = matchStandaloneLabel(md[1], rules);
		if (r) {
			const v = normalizeValue(md[2]);
			if (v) out.push({ rule: r, value: v, source: "inline" });
			return out;
		}
	}
	for (const r of rules) {
		for (const alias of r.aliases) {
			const isWord = /[A-Za-z0-9]$/.test(alias);
			const lead = /(?:^|[\s"'【（(\[{,|;；，])/.source;
			const boundary = isWord ? "(?![A-Za-z0-9_])" : "";
			// Require explicit separator (: = ： tab)
			const re = new RegExp(`${lead}(?:${escapeRegExp(alias)})${boundary}\\s*["'\`]?\\s*(?:[:=：]|\\t+)\\s*`, "gi");
			for (const m of line.matchAll(re)) {
				const rest = line.slice((m.index ?? 0) + m[0].length);
				const vm = rest.match(/^("[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`|[^\s,;"'`，；）)】|]+)/);
				if (!vm) continue;
				const v = normalizeValue(vm[1]);
				if (v) out.push({ rule: r, value: v, source: "inline" });
			}
			// Space-separated single pair on a line (`APP Key 0123abcd...`)
			const spRe = new RegExp(`^\\s*(?:[-*•]\\s*)?(?:${escapeRegExp(alias)})${boundary}\\s+([A-Za-z0-9_\\-+/=.]{8,})\\s*$`, "i");
			const spm = line.match(spRe);
			if (spm) out.push({ rule: r, value: normalizeValue(spm[1]), source: "inline" });
		}
	}
	return out;
}

function isSafePublicValue(val, publicTokens = []) {
	if (!val) return true;
	if (publicTokens.includes(val)) return true;
	if (val.startsWith("<REDACTED:") || val.startsWith("<VAULT:")) return true;
	if (SAFE_URL_RE.test(val) && !val.includes("?")) return true;
	if (DATE_RE.test(val) || VERSION_RE.test(val)) return true;
	return false;
}

function looksHighEntropy(token) {
	if (/^[a-z_]+$/.test(token) || /^[A-Z_]+$/.test(token)) return false;
	const classes = [/[a-z]/, /[A-Z]/, /\d/, /[_+/=-]/].filter((re) => re.test(token)).length;
	return classes >= 3 || (classes >= 2 && /\d/.test(token) && token.length >= 28);
}

/** Infer canonical field name by looking at the label immediately before a selected span. */
export function inferFieldNameBefore(rawText, startOffset, options = {}) {
	const rules = buildRules(options);
	const pos = typeof startOffset === "number" && startOffset >= 0 ? startOffset : rawText.length;
	const before = rawText.slice(0, pos);

	// 1) Check same-line prefix right before selection (`APP Key: <selected>`)
	const lineStart = before.lastIndexOf("\n") + 1;
	const sameLinePrefix = before.slice(lineStart).trim();
	if (sameLinePrefix) {
		const inlineRule = matchStandaloneLabel(sameLinePrefix, rules);
		if (inlineRule) return inlineRule.name;
	}

	// 2) Look back across blank lines ONLY for the immediately preceding non-empty line
	//    (stop at the first non-empty line so prose after a value never inherits an earlier label!)
	const priorLines = before.slice(0, Math.max(0, lineStart)).split(/\r?\n/);
	let blankSeen = 0;
	for (let i = priorLines.length - 1; i >= 0 && blankSeen <= 2; i--) {
		const candidate = priorLines[i].trim();
		if (!candidate) {
			blankSeen += 1;
			continue;
		}
		const r = matchStandaloneLabel(candidate, rules);
		if (r) return r.name;
		break;
	}
	return "";
}

export function assertZeroLeak(fields, redactedText) {
	for (const [name, val] of Object.entries(fields)) {
		if (typeof val === "string" && val.length >= 4 && redactedText.includes(val)) {
			throw new Error(`Zero-leak assertion failed: value for ${name} remained in redacted output`);
		}
	}
}

export function parseMixedText(rawText, options = {}) {
	const text = String(rawText ?? "");
	const rules = buildRules(options);
	const prefix = typeof options.envPrefix === "string" ? options.envPrefix.trim() : "";
	const placeholderPrefix = typeof options.placeholderPrefix === "string" && /^[A-Z_]+$/.test(options.placeholderPrefix) ? options.placeholderPrefix : "REDACTED";
	const publicTokens = Array.isArray(options.publicTokens) ? options.publicTokens : [];
	const unmarked = new Set(Array.isArray(options.unmarkedValues) ? options.unmarkedValues.map((v) => String(v).trim()).filter(Boolean) : []);

	const fields = {};
	const sources = {};
	const valueToName = new Map();

	const assign = (preferredBase, value, source, allowManualOverride = false) => {
		const val = normalizeValue(value);
		if (!val || unmarked.has(val) || val.startsWith(`<${placeholderPrefix}:`)) return "";
		if (!allowManualOverride && isSafePublicValue(val, publicTokens)) return "";
		if (valueToName.has(val)) {
			const existing = valueToName.get(val);
			if (allowManualOverride && preferredBase && existing.includes("DETECTED_SECRET_")) {
				delete fields[existing];
				delete sources[existing];
				valueToName.delete(val);
			} else {
				return existing;
			}
		}
		const base = sanitizeName(preferredBase, `${prefix}CUSTOM_SECRET`);
		let name = base;
		if (Object.hasOwn(fields, name) && fields[name] !== val) {
			let idx = 2;
			while (Object.hasOwn(fields, `${base}_${idx}`)) idx += 1;
			name = `${base}_${idx}`;
		}
		fields[name] = val;
		sources[name] = source;
		valueToName.set(val, name);
		return name;
	};

	// Stage 1: Manual user selections with preceding-label automatic name inference
	let manualIdx = 1;
	for (const span of Array.isArray(options.manualSpans) ? options.manualSpans : []) {
		const val = String(span?.value ?? "").trim();
		if (!val || unmarked.has(val)) continue;
		const rawName = String(span?.name ?? "").trim();
		const isGenericCustom = !rawName || /^(?:[A-Z0-9_]*CUSTOM_SECRET_\d+)$/i.test(rawName);
		let chosenName = rawName;
		if (isGenericCustom) {
			const pos = Number.isInteger(span?.start) && span.start >= 0 ? span.start : text.indexOf(val);
			chosenName = inferFieldNameBefore(text, pos, options) || `${prefix}CUSTOM_SECRET_${manualIdx++}`;
		}
		assign(chosenName, val, "manual", true);
	}

	// Stage 2: Cross-line & blank-line-separated standalone label pairing (up to 2 blank lines)
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const rule = matchStandaloneLabel(lines[i], rules);
		if (!rule) continue;
		let blankCount = 0;
		for (let j = i + 1; j < lines.length && blankCount <= 2; j++) {
			const cand = lines[j].trim();
			if (!cand) {
				blankCount += 1;
				continue;
			}
			// Do not swallow another label line or key:value line
			if (matchStandaloneLabel(cand, rules) || matchInlinePair(lines[j], rules).length > 0) break;
			const val = normalizeValue(cand.split(/\s+/)[0]);
			if (val && !isSafePublicValue(val, publicTokens) && val.length >= rule.minLen) {
				assign(rule.name, val, "cross-line", false);
				i = j;
			}
			break;
		}
	}

	// Stage 3: Inline KV, JSON, Markdown tables, and space-separated lines
	for (const line of lines) {
		for (const hit of matchInlinePair(line, rules)) {
			if (hit.value.length >= hit.rule.minLen) {
				assign(hit.rule.name, hit.value, hit.source, false);
			}
		}
	}

	// Stage 4: Free-text embedded credentials & high-entropy fallback
	let detIdx = 1;
	const detect = (candidate, preferred) => {
		const val = normalizeValue(candidate);
		if (!val || unmarked.has(val) || isSafePublicValue(val, publicTokens) || valueToName.has(val)) return;
		for (const existing of valueToName.keys()) {
			if (existing.includes(val)) return;
		}
		const name = preferred || `${prefix}DETECTED_SECRET_${detIdx++}`;
		assign(name, val, "detected", false);
	};

	for (const m of text.matchAll(/Authorization\s*:\s*Bearer\s+([A-Za-z0-9._\-+/=]{8,})/gi)) detect(m[1], `${prefix}BEARER_TOKEN`);
	for (const m of text.matchAll(/[?&](?:token|key|secret|sign|password|access_token|refresh_token)=([^&\s"'<>]{6,})/gi)) detect(m[1], `${prefix}URL_SECRET`);
	for (const m of text.matchAll(/(?<![A-Za-z0-9_])((?:sk-[A-Za-z0-9_\-]{16,}|rk_(?:test|live)_[A-Za-z0-9]{12,}|whsec_[A-Za-z0-9_\-]{12,}|re_[A-Za-z0-9_\-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{6,}))(?![A-Za-z0-9_])/g)) detect(m[1]);
	for (const m of text.matchAll(/(?<![A-Za-z0-9_])([a-fA-F0-9]{16,64})(?![A-Za-z0-9_])/g)) detect(m[1]);
	for (const m of text.matchAll(/(?<![A-Za-z0-9_/\-.])([A-Za-z0-9+/_\-]{24,128}={0,2})(?![A-Za-z0-9_/\-.])/g)) {
		const cand = m[1];
		if (!looksHighEntropy(cand)) continue;
		const ctx = text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0).toLowerCase();
		if (ctx.includes("http://") || ctx.includes("https://")) continue;
		detect(cand);
	}

	// Stage 5: Longest-first exact replacement + fail-closed zero-leak assertion
	let redactedText = text;
	const entries = [...valueToName.entries()].sort((a, b) => b[0].length - a[0].length);
	for (const [val, name] of entries) {
		redactedText = redactedText.split(val).join(`<${placeholderPrefix}:${name}>`);
	}
	assertZeroLeak(fields, redactedText);

	const items = Object.entries(fields).map(([name, val]) => ({
		name,
		length: val.length,
		fingerprint: createHash("sha256").update(val).digest("hex").slice(0, 8),
		source: sources[name] ?? "detected",
	}));

	return { fields, items, redactedText };
}
