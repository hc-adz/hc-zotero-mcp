/*
 * HC Zotero MCP — tool implementations.
 *
 * Pure logic: every database / filesystem / Zotero call goes through the injected `env`, so this
 * file runs unchanged inside Zotero (see zenv.js) and under Node for testing (see test/).
 *
 * SAFETY: this module only ever issues static, hard-coded SELECT statements. User input is
 * passed exclusively as bound parameters; the only values ever inlined into SQL are integer IDs
 * that were validated with Number.isSafeInteger. Every statement is additionally checked by
 * assertReadOnly() before it reaches the database.
 *
 * The write tools (add_note, organize_items, add_item, update_fields) never write SQL. They
 * validate their input here and then call env's write methods, which use Zotero's own object API.
 * They only run while env.writesEnabled() is true, only touch env.userLibraryID, and log every
 * change with env.appendChangeLog().
 *
 * env contract:
 *   env.query(sql, params, cols, {noCache}) -> Promise<Object[]>   rows mapped by `cols` order
 *   env.normalize(str) -> str              case/diacritic folding identical to Zotero's search
 *   env.storageDir                         absolute path of <dataDir>/storage
 *   env.resolveRelativePath(path)          "attachments:..." -> absolute path, or null
 *   env.joinPath(...parts) -> string
 *   env.fileInfo(path) -> {exists, size}
 *   env.annotationImagePath(libraryID, groupID, key) -> string|null
 *   env.fulltextItemIDs(term, libraryID) -> Promise<int[]|null>   attachment IDs (null = n/a)
 *   env.noteMatchSQL(term) -> Promise<{sql, params}|null>          clause over itemNotes.itemID
 *   env.info() -> Object                                          version/path info
 *
 * write contract (all optional; only the write tools use them):
 *   env.writesEnabled() -> bool             the user's "allow changes" setting
 *   env.userLibraryID                        My Library's ID
 *   env.createNote({libraryID, parentKey, html}) -> {key}
 *   env.organizeItems({libraryID, ops:[{key, tags, collectionKeys}]}) -> [{key, tagsAdded, collectionsAdded}]
 *   env.createItem({libraryID, itemType, fields, creators, tags, collectionKeys}) -> {key}
 *   env.updateItem({libraryID, key, fields, creators}) -> {changed:{field:{before,after}}, creators?:{before,after}}
 *   env.lookupIdentifier(query) -> {status:"found", items:[translatorJSON]} | {status:"notFound"} | {status:"error", error}
 *   env.saveTranslated({libraryID, item, collectionKeys}) -> [key]
 *   env.doiStatus(doi) -> "registered" | "notRegistered" | "unreachable"
 *   env.findFile({libraryID, key, triedDuringImport}) -> {status, attachmentKey?}
 *   env.fileHead(path, n) -> {exists, isFile, size, bytes}        first n bytes of a local file (bytes: Uint8Array|null)
 *   env.downloadToTemp(url, {maxBytes, timeout}) -> {path, size}  throws on failure; caller removes the file
 *   env.removeFile(path) -> Promise
 *   env.attachFile({libraryID, parentKey, path, title, contentType}) -> {key, contentType}   copies the file into Zotero
 *   env.appendChangeLog(entry) -> Promise
 */
var ZMCPTools = (function () {
	"use strict";

	const LINK_MODES = ["imported_file", "imported_url", "linked_file", "linked_url", "embedded_image"];
	const ANNOTATION_TYPES = { 1: "highlight", 2: "note", 3: "image", 4: "ink", 5: "underline", 6: "text" };
	const WRITE_KEYWORDS = /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|DROP|ALTER|CREATE|ATTACH|DETACH|PRAGMA|VACUUM|REINDEX|ANALYZE|SAVEPOINT|RELEASE|BEGIN|COMMIT|ROLLBACK|END)\b/i;
	const KEY_RE = /^[23456789ABCDEFGHIJKLMNPQRSTUVWXYZ]{8}$/;

	// Small English stopword list: dropped from unquoted multi-word queries so that substring
	// matching on e.g. "of"/"on" doesn't flood results.
	const STOPWORDS = new Set(("a an and are as at be by for from has have in into is it its of on or "
		+ "that the their this to was were which with about between over under vs versus via").split(" "));

	// Search field groups and their relevance weights
	const W = {
		title: 10, shortTitle: 8, tags: 7, creatorsLast: 6, creatorsFirst: 3, abstract: 5,
		publication: 3, series: 2, other: 1, notes: 3, noteTitle: 6, annotations: 3, fulltext: 2,
		attachmentTitle: 1
	};
	const ALL_FIELD_GROUPS = ["title", "abstract", "creators", "tags", "publication", "other",
		"notes", "annotations", "fulltext"];

	// Light suffix stripping for single unquoted words, so a term matches its morphological family
	// via prefix matching: experimental -> experiment, practices -> practic, teaching -> teach.
	// Deliberately conservative (stem must keep >= 4 letters); a stem only ever widens a match.
	const SUFFIXES = ["izations", "ization", "ational", "ations", "ation", "ments", "ment", "ness", "ities", "ity",
		"ically", "ical", "ally", "ings", "ing", "ers", "er", "ed", "es", "al", "ly", "s"];
	function stem(word) {
		if (!/^[a-z]+$/.test(word) || word.length < 5) return word;
		for (const suf of SUFFIXES) {
			if (word.endsWith(suf) && word.length - suf.length >= 4) {
				// "ss" endings (class, process) are not plurals
				if (suf === "s" && /(ss|us|is)$/.test(word)) return word;
				return word.slice(0, -suf.length);
			}
		}
		return word;
	}

	const TITLE_COLLATOR =new Intl.Collator(undefined, { sensitivity: "base", ignorePunctuation: true, numeric: true });

	class ToolError extends Error {}

	function assertReadOnly(sql) {
		if (!/^\s*(SELECT|WITH)\b/i.test(sql) || sql.includes(";") || WRITE_KEYWORDS.test(sql)) {
			throw new Error("Internal safety check failed: refusing to run non-SELECT SQL");
		}
	}

	function idList(ids) {
		const out = [];
		for (const id of ids) {
			if (!Number.isSafeInteger(id)) throw new Error("Invalid internal ID");
			out.push(id);
		}
		return out.join(",");
	}

	function escapeLike(s) {
		return s.replace(/[\\%_]/g, "\\$&");
	}

	function chunk(arr, n) {
		const out = [];
		for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
		return out;
	}

	function escapeRegExp(s) {
		return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}

	function htmlToText(html) {
		if (!html) return "";
		return html
			.replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, "")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/(p|div|h[1-6]|li|tr|blockquote|pre)>/gi, "\n")
			.replace(/<li[^>]*>/gi, "• ")
			.replace(/<[^>]+>/g, "")
			.replace(/&nbsp;/g, " ")
			.replace(/&lt;/g, "<").replace(/&gt;/g, ">")
			.replace(/&quot;/g, '"').replace(/&#0*39;|&apos;/g, "'")
			.replace(/&#(\d+);/g, (m, d) => safeCodePoint(parseInt(d, 10), m))
			.replace(/&#x([0-9a-f]+);/gi, (m, h) => safeCodePoint(parseInt(h, 16), m))
			.replace(/&amp;/g, "&")
			.replace(/[ \t]+\n/g, "\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim();
	}

	function safeCodePoint(n, fallback) {
		try { return String.fromCodePoint(n); } catch (e) { return fallback; }
	}

	// Zotero stores dates as "YYYY-MM-DD original" (multipart)
	function parseMultipartDate(v) {
		if (typeof v !== "string") return { str: v, year: null };
		const m = /^(\d{4})-(\d{2})-(\d{2}) ([\s\S]*)$/.exec(v);
		if (!m) return { str: v, year: null };
		return { str: m[4], year: m[1] === "0000" ? null : parseInt(m[1], 10) };
	}

	function truncate(s, n) {
		if (s == null) return s;
		if (n <= 0) return "";
		return s.length > n ? s.slice(0, n) + "…" : s;
	}

	// ----- argument helpers -----
	function intArg(v, def, min, max) {
		if (v === undefined || v === null || v === "") return def;
		const n = Math.floor(Number(v));
		if (!Number.isFinite(n)) throw new ToolError(`Expected a number, got ${JSON.stringify(v)}`);
		return Math.max(min, Math.min(max, n));
	}
	function strArray(v, name) {
		if (v === undefined || v === null) return [];
		if (typeof v === "string") return [v];
		if (!Array.isArray(v) || v.some(x => typeof x !== "string")) {
			throw new ToolError(`'${name}' must be a string or an array of strings`);
		}
		return v;
	}
	function keysArg(v, max) {
		const keys = strArray(v, "keys").map(k => k.trim().toUpperCase()).filter(Boolean);
		if (!keys.length) throw new ToolError("At least one item key is required");
		if (keys.length > max) throw new ToolError(`At most ${max} keys per call`);
		for (const k of keys) {
			if (!KEY_RE.test(k)) throw new ToolError(`'${k}' is not a valid Zotero item key (8 characters, e.g. "ABCD2345")`);
		}
		return [...new Set(keys)];
	}

	// ------------------------------------------------------------------ write helpers (pure)

	// Tag added to items built from the model's own metadata (the fallback when no identifier lookup works)
	const LLM_DATA_TAG = "Created from LLM data";
	// Extra line on journal articles built from the model's data when it gave no DOI (older articles often have none)
	const NO_DOI_NOTE = "No DOI provided by LLM";
	const WRITES_OFF = "Changes to the Zotero library are turned off, so nothing was changed. The user can turn them on in "
		+ "Zotero: Settings → HC Zotero MCP → \"Allow AI apps to add and edit items in My Library\".";
	const MAX_NOTE_CHARS = 100000;
	const MAX_ATTACH_BYTES = 100 * 1024 * 1024;
	const MAX_ATTACHMENTS_PER_ITEM = 3;
const ATTACHMENTS_SCHEMA = {
		type: "array", maxItems: MAX_ATTACHMENTS_PER_ITEM,
		items: {
			type: "object",
			properties: {
				path: { type: "string", description: "Absolute path of a PDF or EPUB already on this computer (e.g. in Downloads)." },
				url: { type: "string", description: "Direct public http(s) link to a PDF or EPUB that needs no login." },
				title: { type: "string", description: "Attachment title (default \"Full Text PDF\")." }
			},
			additionalProperties: false
		},
		description: "PDF/EPUB files to attach to the new item: each has either `path` or `url`. Max 3, 100 MB each. The file is checked to really be a PDF/EPUB. Skips the automatic PDF search."
	};
	const MAX_FIELD_CHARS = 20000;
	const MAX_TAG_CHARS = 255;
	const NON_PRINTING = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

	function escapeHtml(s) {
		return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
	}

	// Inline Markdown on one line of raw text. Everything is HTML-escaped first; code spans and links
	// are swapped for placeholders so emphasis can't reach inside them.
	function inlineMarkdown(raw) {
		const held = [];
		const hold = (html) => `\u0001${held.push(html) - 1}\u0001`;
		let t = raw.replace(/`([^`\n]+)`/g, (m, code) => hold(`<code>${escapeHtml(code)}</code>`));
		t = t.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, text, url) => hold(`<a href="${escapeHtml(url)}">${escapeHtml(text)}</a>`));
		t = escapeHtml(t)
			.replace(/\*\*([^*\n]+?)\*\*/g, "<strong>$1</strong>")
			.replace(/__([^_\n]+?)__/g, "<strong>$1</strong>")
			.replace(/(^|[^*\w])\*([^*\s][^*\n]*?)\*(?![*\w])/g, "$1<em>$2</em>")
			.replace(/(^|[^_\w])_([^_\s][^_\n]*?)_(?![_\w])/g, "$1<em>$2</em>");
		return t.replace(/\u0001(\d+)\u0001/g, (m, i) => held[+i]);
	}

	// A small, safe Markdown subset -> note HTML: headings, paragraphs, bullet/numbered lists, quotes,
	// code blocks, rules, **bold**, *italic*, `code`, [links](https://...). No raw HTML passes through.
	function markdownToHtml(md) {
		const lines = String(md).replace(NON_PRINTING, "").replace(/\r\n?/g, "\n").split("\n");
		const out = [];
		let para = [];
		let list = null;
		const flushPara = () => {
			if (para.length) out.push(`<p>${para.map(inlineMarkdown).join("<br>")}</p>`);
			para = [];
		};
		const flushList = () => {
			if (list) out.push(`<${list.type}>${list.items.map(x => `<li>${inlineMarkdown(x)}</li>`).join("")}</${list.type}>`);
			list = null;
		};
		const flush = () => { flushPara(); flushList(); };
		let m;
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i];
			if (/^\s*```/.test(line)) {
				flush();
				const code = [];
				for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
				out.push(`<pre>${escapeHtml(code.join("\n"))}</pre>`);
			}
			else if (!line.trim()) {
				flush();
			}
			else if ((m = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line))) {
				flush();
				out.push(`<h${m[1].length}>${inlineMarkdown(m[2])}</h${m[1].length}>`);
			}
			else if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
				flush();
				out.push("<hr>");
			}
			else if ((m = /^\s{0,3}>\s?(.*)$/.exec(line))) {
				flush();
				const quote = [m[1]];
				while (i + 1 < lines.length && (m = /^\s{0,3}>\s?(.*)$/.exec(lines[i + 1]))) { quote.push(m[1]); i++; }
				out.push(`<blockquote><p>${quote.map(inlineMarkdown).join("<br>")}</p></blockquote>`);
			}
			else if ((m = /^\s*(?:([-*+])|\d{1,9}[.)])\s+(.*)$/.exec(line))) {
				flushPara();
				const type = m[1] ? "ul" : "ol";
				if (list && list.type !== type) flushList();
				if (!list) list = { type, items: [] };
				list.items.push(m[2]);
			}
			else if (list && /^\s{2,}\S/.test(line)) {
				list.items[list.items.length - 1] += " " + line.trim();
			}
			else {
				flushList();
				para.push(line.trim());
			}
		}
		flush();
		return out.join("\n");
	}

	function textToHtml(text) {
		return String(text).replace(NON_PRINTING, "").replace(/\r\n?/g, "\n").split(/\n\s*\n/)
			.filter(p => p.trim())
			.map(p => `<p>${p.trim().split("\n").map(escapeHtml).join("<br>")}</p>`)
			.join("\n");
	}

	// ----- identifiers
	function isbnChars(s) {
		return String(s).toUpperCase().replace(/[^0-9X]/g, "");
	}
	function validISBN10(d) {
		if (!/^\d{9}[\dX]$/.test(d)) return false;
		let sum = 0;
		for (let i = 0; i < 10; i++) sum += (d[i] === "X" ? 10 : +d[i]) * (10 - i);
		return sum % 11 === 0;
	}
	function validISBN13(d) {
		if (!/^97[89]\d{10}$/.test(d)) return false;
		let sum = 0;
		for (let i = 0; i < 13; i++) sum += +d[i] * (i % 2 ? 3 : 1);
		return sum % 10 === 0;
	}
	function toISBN13(d) {
		if (d.length === 13) return d;
		const core = "978" + d.slice(0, 9);
		let sum = 0;
		for (let i = 0; i < 12; i++) sum += +core[i] * (i % 2 ? 3 : 1);
		return core + ((10 - (sum % 10)) % 10);
	}
	// Every valid ISBN in a field value (Zotero's ISBN field often holds several), as ISBN-13
	function isbnsIn(value) {
		const found = String(value || "").toUpperCase().replace(/(\d)-(?=[\dX])/g, "$1").match(/\b(?:97[89]\d{10}|\d{9}[\dX])\b/g) || [];
		return found.filter(d => (d.length === 13 ? validISBN13(d) : validISBN10(d))).map(toISBN13);
	}

	function cleanDOI(doi) {
		let d = doi.replace(/[.,;:'"\]}>]+$/, "");
		while (d.endsWith(")") && (d.match(/\(/g) || []).length < (d.match(/\)/g) || []).length) d = d.slice(0, -1);
		return d;
	}

	/**
	 * Recognise one identifier in free text: a DOI (or doi.org link), SSRN ID or link, arXiv ID or link,
	 * PubMed ID (needs a "PMID" prefix or a PubMed link), or ISBN-10/13 (checksum verified).
	 * Returns { type, value, query } where `query` is what Zotero.Translate.Search.setIdentifier takes.
	 * SSRN has no lookup of its own, but every SSRN paper has the DOI 10.2139/ssrn.<id>.
	 */
	function parseIdentifier(raw) {
		let s = String(raw ?? "").replace(NON_PRINTING, "").trim();
		if (!s || s.length > 500) return null;
		try { s = decodeURIComponent(s); } catch (e) {}
		let m;
		if ((m = /\b(10\.\d{4,9}\/[^\s"<>]+)/.exec(s))) {
			const doi = cleanDOI(m[1]);
			return { type: "DOI", value: doi, query: { DOI: doi } };
		}
		if (/ssrn/i.test(s) && (m = /(?:abstract_?id=|abstract=|ssrn[\s.:#-]*(?:id[\s.:#-]*)?)(\d{5,8})\b/i.exec(s))) {
			return { type: "SSRN", value: m[1], query: { DOI: `10.2139/ssrn.${m[1]}` } };
		}
		if ((m = /arxiv(?:\.org\/(?:abs|pdf)\/|\s*:\s*|\s+)([a-z-]+(?:\.[a-z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i.exec(s))
			|| (m = /^(\d{4}\.\d{4,5})(?:v\d+)?$/.exec(s))) {
			return { type: "arXiv", value: m[1], query: { arXiv: m[1] } };
		}
		if ((m = /\bpmid\s*:?\s*(\d{1,9})\b/i.exec(s)) || (m = /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,9})/i.exec(s))) {
			return { type: "PMID", value: m[1], query: { PMID: m[1] } };
		}
		if (/^(?:isbn(?:-?1[03])?\s*:?\s*)?[\dXx][\dXx\s-]{8,20}$/i.test(s)) {
			const d = isbnChars(s.replace(/^isbn(?:-?1[03])?/i, ""));
			if ((d.length === 10 && validISBN10(d)) || (d.length === 13 && validISBN13(d))) {
				return { type: "ISBN", value: toISBN13(d), query: { ISBN: d } };
			}
		}
		return null;
	}

	// ----- fuzzy title matching
	// Do two titles name the same work? Titles a model has seen online are often slightly off: typos,
	// British/American spelling, a missing or extra subtitle, a site name appended ("... | JSTOR"),
	// "&" for "and", HTML or odd punctuation. So the titles match when most words of the shorter one
	// have a close counterpart in the longer one. A different key word in a short title still counts
	// as a different work ("Teaching with AI" vs "Teaching with VR").
	const TITLE_MATCH_THRESHOLD = 0.6;

	function titleWords(title, normalize) {
		const t = String(title || "")
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+\|\s+[^|]{1,60}$/, "") // trailing " | Site name"
			.replace(/&/g, " and ");
		return [...new Set(normalize(t).split(/[^\p{L}\p{N}]+/u).filter(w => w.length > 1 && !STOPWORDS.has(w)).map(stem))];
	}

	// Edit distance with swapped neighbours counting as one edit ("feild" -> "field"), giving up
	// early once it exceeds `max`
	function withinEdits(a, b, max) {
		if (Math.abs(a.length - b.length) > max) return false;
		let prev2 = null;
		let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
		for (let i = 1; i <= a.length; i++) {
			const cur = [i];
			let best = i;
			for (let j = 1; j <= b.length; j++) {
				let d = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
				if (prev2 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d = Math.min(d, prev2[j - 2] + 1);
				cur[j] = d;
				if (d < best) best = d;
			}
			if (best > max) return false;
			prev2 = prev;
			prev = cur;
		}
		return prev[b.length] <= max;
	}

	function closeWords(a, b) {
		if (a === b) return true;
		const short = Math.min(a.length, b.length);
		if (short < 4) return false; // short words (AI, VR, 3D, gene) must match exactly
		if (short >= 5 && (a.startsWith(b) || b.startsWith(a))) return true; // stemming leftovers
		return withinEdits(a, b, short >= 8 ? 2 : 1);
	}

	// How many of the shorter title's words have a close counterpart in the other
	function titleOverlap(expected, actual, normalize) {
		const a = titleWords(expected, normalize);
		const b = titleWords(actual, normalize);
		if (!a.length || !b.length) return { shared: 0, size: 0, empty: !a.length };
		const [small, large] = a.length <= b.length ? [a, b] : [b, a];
		let shared = 0;
		for (const w of small) if (large.some(x => closeWords(w, x))) shared++;
		return { shared, size: small.length };
	}

	// Share of the shorter title's words found (closely) in the other: 0..1, or null if either is empty
	function titleSimilarity(expected, actual, normalize) {
		const o = titleOverlap(expected, actual, normalize);
		return o.size ? o.shared / o.size : null;
	}

	// Short titles (3 meaningful words or fewer) must agree on every word, allowing typos within words:
	// one different word there usually means a different work ("Gene expression in mice" vs "... maize").
	// Longer titles may differ in up to 40% of the shorter title's words.
	function titlesMatch(expected, actual, normalize) {
		const o = titleOverlap(expected, actual, normalize);
		if (!o.size) return o.empty;
		return o.size <= 3 ? o.shared === o.size : o.shared / o.size >= TITLE_MATCH_THRESHOLD;
	}

	// ======================================================================================

	function create(env) {
		let metaPromise = null;

		async function q(sql, params, cols, opts) {
			assertReadOnly(sql);
			return env.query(sql, params || [], cols, opts || {});
		}

		async function columnExists(table, col) {
			try {
				await q(`SELECT ${col} FROM ${table} LIMIT 0`, [], [col]);
				return true;
			}
			catch (e) {
				return false;
			}
		}

		// Lookup tables are tiny and only change with schema updates: load once per session.
		function meta() {
			if (!metaPromise) {
				metaPromise = loadMeta().catch((e) => { metaPromise = null; throw e; });
			}
			return metaPromise;
		}

		async function loadMeta() {
			const m = {
				fieldName: new Map(), fieldID: new Map(), typeName: new Map(), typeID: new Map(),
				creatorType: new Map()
			};
			for (const r of await q("SELECT fieldID, fieldName FROM fieldsCombined", [], ["fieldID", "fieldName"])) {
				m.fieldName.set(r.fieldID, r.fieldName);
				m.fieldID.set(r.fieldName, r.fieldID);
			}
			for (const r of await q("SELECT itemTypeID, typeName FROM itemTypesCombined", [], ["itemTypeID", "typeName"])) {
				m.typeName.set(r.itemTypeID, r.typeName);
				m.typeID.set(r.typeName, r.itemTypeID);
			}
			for (const r of await q("SELECT creatorTypeID, creatorType FROM creatorTypes", [], ["creatorTypeID", "creatorType"])) {
				m.creatorType.set(r.creatorTypeID, r.creatorType);
			}
			const mapped = async (base) => {
				const id = m.fieldID.get(base);
				if (id === undefined) return [];
				const rows = await q("SELECT DISTINCT fieldID FROM baseFieldMappingsCombined WHERE baseFieldID=?", [id], ["fieldID"]);
				return [id, ...rows.map(r => r.fieldID)];
			};
			m.titleIDs = new Set(await mapped("title"));
			m.dateIDs = new Set(await mapped("date"));
			m.pubIDs = new Set(await mapped("publicationTitle"));
			m.ids = (...names) => names.map(n => m.fieldID.get(n)).filter(x => x !== undefined);

			// Field -> search group/weight
			m.fieldGroup = new Map();
			for (const [id, name] of m.fieldName) {
				let g;
				if (m.titleIDs.has(id)) g = ["title", W.title];
				else if (name === "shortTitle") g = ["title", W.shortTitle];
				else if (name === "abstractNote") g = ["abstract", W.abstract];
				else if (m.pubIDs.has(id)) g = ["publication", W.publication];
				else if (/^(series|seriesTitle|conferenceName|proceedingsTitle)$/.test(name)) g = ["publication", W.series];
				else if (name === "date" || /Date$/.test(name) || m.dateIDs.has(id)) g = null;
				// Not topical: URLs/catalog boilerplate would only add noise
				else if (/^(url|libraryCatalog|rights|archiveLocation|callNumber|accessDate)$/.test(name)) g = null;
				else g = ["other", W.other];
				if (g) m.fieldGroup.set(id, g);
			}

			// Newer schemas store case/diacritic-folded copies (NULL when equal to the ASCII-lowercased
			// value). Use them when present, exactly like Zotero's own search does.
			const norm = async (table, col, alias) =>
				(await columnExists(table, col + "Normalized")) ? `COALESCE(${alias}.${col}Normalized, ${alias}.${col})` : `${alias}.${col}`;
			m.sqlValue = await norm("itemDataValues", "value", "V");
			m.sqlTag = await norm("tags", "name", "T");
			m.sqlLast = await norm("creators", "lastName", "C");
			m.sqlFirst = await norm("creators", "firstName", "C");
			m.sqlAnnText = await norm("itemAnnotations", "text", "AN");
			m.sqlAnnComment = await norm("itemAnnotations", "comment", "AN");
			m.hasFulltextItems = await columnExists("fulltextItems", "indexedPages");
			return m;
		}

		async function libraries() {
			const rows = await q(
				"SELECT L.libraryID, L.type, L.editable, G.name AS groupName, G.groupID, F.name AS feedName "
				+ "FROM libraries L LEFT JOIN groups G ON G.libraryID=L.libraryID "
				+ "LEFT JOIN feeds F ON F.libraryID=L.libraryID",
				[], ["libraryID", "type", "editable", "groupName", "groupID", "feedName"]
			);
			return rows.map(r => ({
				libraryID: r.libraryID,
				type: r.type,
				name: r.type === "user" ? "My Library" : (r.groupName || r.feedName || r.type),
				groupID: r.groupID ?? null,
				editable: !!r.editable
			}));
		}

		// Resolve item keys -> rows. Keys are unique per library; without libraryID, all
		// non-feed libraries are searched.
		async function resolveKeys(keys, libraryID) {
			const params = [...keys];
			let sql = "SELECT I.itemID, I.key, I.libraryID, I.itemTypeID, I.dateAdded, I.dateModified, "
				+ "(I.itemID IN (SELECT itemID FROM deletedItems)) AS trashed "
				+ "FROM items I JOIN libraries L ON L.libraryID=I.libraryID "
				+ `WHERE I.key IN (${keys.map(() => "?").join(",")}) AND L.type != 'feed'`;
			if (libraryID !== undefined && libraryID !== null) {
				sql += " AND I.libraryID=?";
				params.push(intArg(libraryID, 1, 0, 1e9));
			}
			return q(sql, params, ["itemID", "key", "libraryID", "itemTypeID", "dateAdded", "dateModified", "trashed"], { noCache: true });
		}

		function libExtra(libraryID, obj) {
			if (libraryID !== 1) obj.libraryID = libraryID;
			return obj;
		}

		// ---------------------------------------------------------------- collections
		async function allCollections(libraryID) {
			const params = [];
			let sql = "SELECT C.collectionID, C.key, C.collectionName, C.parentCollectionID, C.libraryID, "
				+ "(SELECT COUNT(*) FROM collectionItems CI WHERE CI.collectionID=C.collectionID "
				+ "AND CI.itemID NOT IN (SELECT itemID FROM deletedItems)) AS n "
				+ "FROM collections C WHERE C.collectionID NOT IN (SELECT collectionID FROM deletedCollections)";
			if (libraryID !== undefined && libraryID !== null) {
				sql += " AND C.libraryID=?";
				params.push(libraryID);
			}
			const rows = await q(sql, params, ["collectionID", "key", "collectionName", "parentCollectionID", "libraryID", "n"]);
			const byID = new Map(rows.map(r => [r.collectionID, r]));
			const pathOf = (r, depth = 0) => {
				if (r._path) return r._path;
				const parent = r.parentCollectionID ? byID.get(r.parentCollectionID) : null;
				r._path = parent && depth < 100 ? pathOf(parent, depth + 1) + " / " + r.collectionName : r.collectionName;
				return r._path;
			};
			const children = new Map();
			for (const r of rows) {
				pathOf(r);
				if (r.parentCollectionID) {
					if (!children.has(r.parentCollectionID)) children.set(r.parentCollectionID, []);
					children.get(r.parentCollectionID).push(r.collectionID);
				}
			}
			return { rows, byID, children };
		}

		async function collectionScope(key, libraryID, recursive) {
			const c = await allCollections(libraryID);
			const k = String(key).trim();
			let root = c.rows.find(r => r.key === k.toUpperCase());
			if (!root) {
				// Accept a collection name or path as a convenience
				const nk = env.normalize(k);
				const matches = c.rows.filter(r => env.normalize(r.collectionName) === nk || env.normalize(r._path) === nk);
				if (matches.length === 1) root = matches[0];
				else if (matches.length > 1) {
					throw new ToolError(`Collection name '${k}' is ambiguous; use one of these keys: `
						+ matches.map(r => `${r.key} (${r._path})`).join(", "));
				}
			}
			if (!root) throw new ToolError(`Collection '${k}' not found. Use list_collections to get collection keys.`);
			const ids = [root.collectionID];
			if (recursive) {
				for (let i = 0; i < ids.length; i++) {
					for (const ch of c.children.get(ids[i]) || []) ids.push(ch);
				}
			}
			return { ids, root };
		}

		async function listCollections(args) {
			const libraryID = args.libraryID != null ? intArg(args.libraryID, 1, 0, 1e9) : null;
			const c = await allCollections(libraryID);
			let rows = c.rows;
			if (args.query) {
				const nq = env.normalize(String(args.query));
				rows = rows.filter(r => env.normalize(r._path).includes(nq));
			}
			rows.sort((a, b) => a.libraryID - b.libraryID || a._path.localeCompare(b._path));
			const limit = intArg(args.limit, 500, 1, 5000);
			return {
				total: rows.length,
				collections: rows.slice(0, limit).map(r => libExtra(r.libraryID, {
					key: r.key,
					name: r.collectionName,
					path: r._path,
					parentKey: r.parentCollectionID ? (c.byID.get(r.parentCollectionID) || {}).key || null : null,
					items: r.n
				}))
			};
		}

		// ---------------------------------------------------------------- tags
		async function listTags(args) {
			const m = await meta();
			const params = [];
			const where = ["IT.itemID NOT IN (SELECT itemID FROM deletedItems)",
				"I.libraryID NOT IN (SELECT libraryID FROM libraries WHERE type='feed')"];
			if (args.libraryID != null) {
				where.push("I.libraryID=?");
				params.push(intArg(args.libraryID, 1, 0, 1e9));
			}
			if (args.query) {
				where.push(`${m.sqlTag} LIKE ? ESCAPE '\\'`);
				params.push("%" + escapeLike(env.normalize(String(args.query))) + "%");
			}
			if (args.includeAutomatic === false) where.push("IT.type=0");
			const limit = intArg(args.limit, 100, 1, 2000);
			const rows = await q(
				"SELECT T.name AS name, COUNT(DISTINCT IT.itemID) AS n, MIN(IT.type) AS type, COUNT(*) OVER () AS total "
				+ "FROM tags T JOIN itemTags IT ON IT.tagID=T.tagID JOIN items I ON I.itemID=IT.itemID "
				+ "WHERE " + where.join(" AND ") + " GROUP BY T.tagID ORDER BY n DESC, T.name COLLATE NOCASE LIMIT ?",
				[...params, limit], ["name", "n", "type", "total"]
			);
			return {
				total: rows.length ? rows[0].total : 0,
				tags: rows.map(r => (r.type ? { tag: r.name, items: r.n, automatic: true } : { tag: r.name, items: r.n }))
			};
		}

		// ---------------------------------------------------------------- attachments
		async function attachmentRows(where, ids) {
			const m = await meta();
			const [titleID] = m.ids("title");
			const [urlID] = m.ids("url");
			const ft = m.hasFulltextItems
				? "F.indexedPages, F.totalPages, F.indexedChars, F.totalChars"
				: "NULL, NULL, NULL, NULL";
			const rows = await q(
				"SELECT A.itemID, I.key, I.libraryID, A.parentItemID, A.linkMode, A.contentType, A.path, "
				+ "(SELECT V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID WHERE D.itemID=A.itemID AND D.fieldID=?) AS title, "
				+ "(SELECT V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID WHERE D.itemID=A.itemID AND D.fieldID=?) AS url, "
				+ ft + ", "
				+ "(SELECT COUNT(*) FROM itemAnnotations AN WHERE AN.parentItemID=A.itemID) AS annotations, "
				+ "G.groupID "
				+ "FROM itemAttachments A JOIN items I ON I.itemID=A.itemID "
				+ (m.hasFulltextItems ? "LEFT JOIN fulltextItems F ON F.itemID=A.itemID " : "")
				+ "LEFT JOIN groups G ON G.libraryID=I.libraryID "
				+ `WHERE (${where.replace(/\$IDS/g, idList(ids))}) AND A.itemID NOT IN (SELECT itemID FROM deletedItems) `
				+ "ORDER BY A.parentItemID, (A.contentType='application/pdf') DESC, I.dateAdded",
				[titleID ?? -1, urlID ?? -1],
				["itemID", "key", "libraryID", "parentItemID", "linkMode", "contentType", "path", "title", "url",
					"indexedPages", "totalPages", "indexedChars", "totalChars", "annotations", "groupID"],
				{ noCache: true }
			);
			return rows.map(formatAttachment);
		}

		function formatAttachment(r) {
			const linkMode = LINK_MODES[r.linkMode] || String(r.linkMode);
			const out = { key: r.key, title: r.title || null, contentType: r.contentType || null, linkMode };
			if (r.libraryID !== 1) out.libraryID = r.libraryID;
			let path = null;
			if (r.linkMode === 3) {
				out.url = r.url || null;
			}
			else if (r.path) {
				if (r.path.startsWith("storage:")) {
					path = env.joinPath(env.storageDir, r.key, r.path.slice(8));
				}
				else if (r.path.startsWith("attachments:")) {
					path = env.resolveRelativePath(r.path);
					if (!path) out.pathError = "Relative path but no Linked Attachment Base Directory is set in Zotero";
				}
				else {
					path = r.path;
				}
				if (r.linkMode === 1 && r.url) out.url = r.url;
			}
			if (path) {
				out.path = path;
				const fi = env.fileInfo(path);
				out.exists = fi.exists;
				if (fi.exists && fi.size != null) out.sizeBytes = fi.size;
			}
			// Zotero's extracted full text (plain UTF-8) lives next to the file
			if (r.linkMode !== 3) {
				const cache = env.joinPath(env.storageDir, r.key, ".zotero-ft-cache");
				if (env.fileInfo(cache).exists) out.fulltextCachePath = cache;
			}
			if (r.indexedChars != null || r.indexedPages != null) {
				out.indexed = {};
				if (r.totalPages != null) out.indexed.pages = `${r.indexedPages ?? "?"}/${r.totalPages}`;
				if (r.indexedChars != null) out.indexed.chars = r.indexedChars;
			}
			if (r.annotations) out.annotations = r.annotations;
			out._parentItemID = r.parentItemID;
			out._itemID = r.itemID;
			return out;
		}

		function stripInternal(o) {
			delete o._parentItemID;
			delete o._itemID;
			return o;
		}

		async function getAttachments(args) {
			const keys = keysArg(args.keys ?? args.key, 50);
			const rows = await resolveKeys(keys, args.libraryID);
			const found = new Map(rows.map(r => [r.key, r]));
			const ids = rows.map(r => r.itemID);
			const atts = ids.length ? await attachmentRows("A.parentItemID IN ($IDS) OR A.itemID IN ($IDS)", ids) : [];
			const results = [];
			for (const key of keys) {
				const r = found.get(key);
				if (!r) {
					results.push({ key, error: "Item not found" });
					continue;
				}
				const list = atts.filter(a => a._parentItemID === r.itemID || a._itemID === r.itemID).map(a => stripInternal({ ...a }));
				results.push({ key, attachments: list });
			}
			return { items: results };
		}

		// ---------------------------------------------------------------- item summaries
		function creatorString(list) {
			if (!list || !list.length) return null;
			const names = list.map(c => (c.fieldMode === 1 ? c.lastName : c.lastName || c.firstName)).filter(Boolean);
			if (names.length <= 3) return names.join(", ");
			return names.slice(0, 3).join(", ") + " et al.";
		}

		// Compact records for a page of results (a handful of batched queries, no per-item loops)
		async function summaries(itemIDs, opts) {
			if (!itemIDs.length) return [];
			const m = await meta();
			const ids = idList(itemIDs);
			const wanted = new Set([...m.titleIDs, ...m.dateIDs, ...m.pubIDs, ...m.ids("DOI")]);
			if (opts.includeAbstract) for (const id of m.ids("abstractNote")) wanted.add(id);

			const base = await q(
				`SELECT itemID, key, libraryID, itemTypeID, dateAdded FROM items WHERE itemID IN (${ids})`,
				[], ["itemID", "key", "libraryID", "itemTypeID", "dateAdded"], { noCache: true }
			);
			const recs = new Map(base.map(r => [r.itemID, { r, fields: {}, creators: [], tags: [] }]));

			const fieldRows = await q(
				"SELECT D.itemID, D.fieldID, V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID "
				+ `WHERE D.itemID IN (${ids}) AND D.fieldID IN (${idList([...wanted])})`,
				[], ["itemID", "fieldID", "value"], { noCache: true }
			);
			for (const f of fieldRows) {
				const rec = recs.get(f.itemID);
				if (m.titleIDs.has(f.fieldID)) rec.fields.title = f.value;
				else if (m.dateIDs.has(f.fieldID)) rec.fields.date = f.value;
				else if (m.pubIDs.has(f.fieldID)) rec.fields.publication = f.value;
				else rec.fields[m.fieldName.get(f.fieldID)] = f.value;
			}
			const creatorRows = await q(
				"SELECT IC.itemID, C.firstName, C.lastName, C.fieldMode FROM itemCreators IC "
				+ `JOIN creators C ON C.creatorID=IC.creatorID WHERE IC.itemID IN (${ids}) ORDER BY IC.itemID, IC.orderIndex`,
				[], ["itemID", "firstName", "lastName", "fieldMode"], { noCache: true }
			);
			for (const c of creatorRows) recs.get(c.itemID).creators.push(c);

			const attRows = await q(
				"SELECT parentItemID, SUM(contentType='application/pdf') AS pdf, COUNT(*) AS n FROM itemAttachments "
				+ `WHERE parentItemID IN (${ids}) AND linkMode != 3 AND itemID NOT IN (SELECT itemID FROM deletedItems) GROUP BY parentItemID`,
				[], ["parentItemID", "pdf", "n"], { noCache: true }
			);
			const atts = new Map(attRows.map(a => [a.parentItemID, a]));

			const noteRows = await q(
				`SELECT itemID, title FROM itemNotes WHERE itemID IN (${ids})`, [], ["itemID", "title"], { noCache: true }
			);
			const noteTitles = new Map(noteRows.map(n => [n.itemID, n.title]));

			if (opts.includeTags) {
				const tagRows = await q(
					`SELECT IT.itemID, T.name FROM itemTags IT JOIN tags T ON T.tagID=IT.tagID WHERE IT.itemID IN (${ids})`,
					[], ["itemID", "name"], { noCache: true }
				);
				for (const t of tagRows) recs.get(t.itemID).tags.push(t.name);
			}

			// Items without an abstract (web pages, reports, blog posts...): use the opening of
			// Zotero's extracted text instead, so the model can still judge relevance.
			const excerpts = new Map();
			if (opts.includeAbstract && env.readTextPrefix) {
				const missing = itemIDs.filter(id => recs.has(id) && !recs.get(id).fields.abstractNote);
				if (missing.length) {
					const attRows2 = await q(
						"SELECT COALESCE(A.parentItemID, A.itemID) AS top, I.key FROM itemAttachments A JOIN items I ON I.itemID=A.itemID "
						+ `WHERE (A.parentItemID IN (${idList(missing)}) OR A.itemID IN (${idList(missing)})) AND A.linkMode != 3 `
						+ "AND A.itemID NOT IN (SELECT itemID FROM deletedItems) "
						+ "ORDER BY (A.contentType='application/pdf') DESC, I.dateAdded",
						[], ["top", "key"], { noCache: true }
					);
					const firstAtt = new Map();
					for (const a of attRows2) {
						if (!firstAtt.has(a.top)) firstAtt.set(a.top, []);
						firstAtt.get(a.top).push(a.key);
					}
					const chars = opts.abstractChars || 1500;
					await Promise.all([...firstAtt].map(async ([top, keys]) => {
						for (const key of keys) {
							const text = await env.readTextPrefix(env.joinPath(env.storageDir, key, ".zotero-ft-cache"), chars * 4 + 512)
								.catch(() => null);
							if (text && text.trim()) {
								excerpts.set(top, truncate(text.replace(/\s+/g, " ").trim(), chars));
								return;
							}
						}
					}));
				}
			}

			const out = [];
			for (const id of itemIDs) {
				const rec = recs.get(id);
				if (!rec) continue;
				const { r, fields } = rec;
				const type = m.typeName.get(r.itemTypeID);
				const o = { key: r.key, type };
				if (r.libraryID !== 1) o.libraryID = r.libraryID;
				o.title = fields.title ?? noteTitles.get(id) ?? null;
				const cs = creatorString(rec.creators);
				if (cs) o.creators = cs;
				if (fields.date) {
					const d = parseMultipartDate(fields.date);
					if (d.year) o.year = d.year;
					else if (d.str) o.date = d.str;
				}
				if (fields.publication) o.publication = fields.publication;
				if (fields.DOI) o.doi = fields.DOI;
				const a = atts.get(id);
				if (a) o.files = a.pdf ? { pdf: a.pdf, other: a.n - a.pdf } : { other: a.n };
				if (opts.includeTags && rec.tags.length) o.tags = rec.tags;
				if (opts.includeAbstract && fields.abstractNote) o.abstract = truncate(fields.abstractNote, opts.abstractChars || 1500);
				else if (excerpts.has(id)) o.excerpt = excerpts.get(id);
				if (opts.extra) Object.assign(o, opts.extra(id));
				out.push(o);
			}
			return out;
		}

		// ---------------------------------------------------------------- get_items
		async function getItems(args) {
			const m = await meta();
			const keys = keysArg(args.keys ?? args.key, 50);
			const noteChars = intArg(args.noteChars, 2000, 0, 200000);
			const rows = await resolveKeys(keys, args.libraryID);
			const byKey = new Map(rows.map(r => [r.key, r]));
			const ids = rows.map(r => r.itemID);
			if (!ids.length) return { items: keys.map(key => ({ key, error: "Item not found" })) };
			const idsSQL = idList(ids);

			const fieldRows = await q(
				"SELECT D.itemID, D.fieldID, V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID "
				+ `WHERE D.itemID IN (${idsSQL})`, [], ["itemID", "fieldID", "value"], { noCache: true }
			);
			const creatorRows = await q(
				"SELECT IC.itemID, C.firstName, C.lastName, C.fieldMode, IC.creatorTypeID FROM itemCreators IC "
				+ `JOIN creators C ON C.creatorID=IC.creatorID WHERE IC.itemID IN (${idsSQL}) ORDER BY IC.itemID, IC.orderIndex`,
				[], ["itemID", "firstName", "lastName", "fieldMode", "creatorTypeID"], { noCache: true }
			);
			const tagRows = await q(
				`SELECT IT.itemID, T.name, IT.type FROM itemTags IT JOIN tags T ON T.tagID=IT.tagID WHERE IT.itemID IN (${idsSQL}) ORDER BY T.name COLLATE NOCASE`,
				[], ["itemID", "name", "type"], { noCache: true }
			);
			const collRows = await q(
				"SELECT CI.itemID, C.key, C.collectionName FROM collectionItems CI JOIN collections C ON C.collectionID=CI.collectionID "
				+ `WHERE CI.itemID IN (${idsSQL}) AND C.collectionID NOT IN (SELECT collectionID FROM deletedCollections)`,
				[], ["itemID", "key", "collectionName"], { noCache: true }
			);
			const relRows = await q(
				"SELECT R.itemID, P.predicate, R.object FROM itemRelations R JOIN relationPredicates P ON P.predicateID=R.predicateID "
				+ `WHERE R.itemID IN (${idsSQL}) AND P.predicate='dc:relation'`,
				[], ["itemID", "predicate", "object"], { noCache: true }
			);
			// Child notes, plus the item's own note if it is a note
			const noteRows = await q(
				"SELECT N.itemID, N.parentItemID, N.note, N.title, I.key FROM itemNotes N JOIN items I ON I.itemID=N.itemID "
				+ `WHERE (N.parentItemID IN (${idsSQL}) OR N.itemID IN (${idsSQL})) AND N.itemID NOT IN (SELECT itemID FROM deletedItems) `
				+ "ORDER BY I.dateAdded",
				[], ["itemID", "parentItemID", "note", "title", "key"], { noCache: true }
			);
			const parentRows = await q(
				"SELECT X.itemID, P.key FROM (SELECT itemID, parentItemID FROM itemAttachments WHERE parentItemID IS NOT NULL "
				+ "UNION ALL SELECT itemID, parentItemID FROM itemNotes WHERE parentItemID IS NOT NULL "
				+ "UNION ALL SELECT itemID, parentItemID FROM itemAnnotations) X JOIN items P ON P.itemID=X.parentItemID "
				+ `WHERE X.itemID IN (${idsSQL})`,
				[], ["itemID", "key"], { noCache: true }
			);
			const parents = new Map(parentRows.map(r => [r.itemID, r.key]));
			const atts = await attachmentRows("A.parentItemID IN ($IDS) OR A.itemID IN ($IDS)", ids);

			const items = [];
			for (const key of keys) {
				const r = byKey.get(key);
				if (!r) {
					items.push({ key, error: "Item not found" });
					continue;
				}
				const id = r.itemID;
				const o = { key, itemType: m.typeName.get(r.itemTypeID) };
				if (r.libraryID !== 1) o.libraryID = r.libraryID;
				if (r.trashed) o.inTrash = true;
				if (parents.has(id)) o.parentKey = parents.get(id);
				const fields = {};
				for (const f of fieldRows) {
					if (f.itemID !== id) continue;
					const name = m.fieldName.get(f.fieldID) || String(f.fieldID);
					if (m.dateIDs.has(f.fieldID)) {
						const d = parseMultipartDate(f.value);
						fields[name] = d.str;
						if (d.year) o.year = d.year;
					}
					else {
						fields[name] = f.value;
					}
				}
				o.fields = fields;
				const creators = creatorRows.filter(c => c.itemID === id).map((c) => {
					const type = m.creatorType.get(c.creatorTypeID) || "author";
					return c.fieldMode === 1 ? { name: c.lastName, type } : { last: c.lastName, first: c.firstName, type };
				});
				if (creators.length) o.creators = creators;
				const tags = tagRows.filter(t => t.itemID === id).map(t => t.name);
				if (tags.length) o.tags = tags;
				const colls = collRows.filter(c => c.itemID === id).map(c => ({ key: c.key, name: c.collectionName }));
				if (colls.length) o.collections = colls;
				const related = relRows.filter(x => x.itemID === id)
					.map(x => (/\/items\/([A-Z0-9]{8})$/.exec(x.object) || [])[1]).filter(Boolean);
				if (related.length) o.relatedKeys = related;
				o.dateAdded = r.dateAdded;
				o.dateModified = r.dateModified;

				const own = noteRows.find(n => n.itemID === id);
				if (own) {
					const text = htmlToText(own.note);
					o.note = { title: own.title, chars: text.length, text: truncate(text, noteChars) };
				}
				const childAtts = atts.filter(a => a._parentItemID === id || a._itemID === id).map(a => stripInternal({ ...a }));
				if (childAtts.length) o.attachments = childAtts;
				const notes = noteRows.filter(n => n.parentItemID === id).map((n) => {
					const text = htmlToText(n.note);
					const no = { key: n.key, title: n.title, chars: text.length };
					if (noteChars > 0) no.text = truncate(text, noteChars);
					return no;
				});
				if (notes.length) o.notes = notes;
				o.zoteroUri = r.libraryID === 1 ? `zotero://select/library/items/${key}` : undefined;
				items.push(o);
			}
			return { items };
		}

		// ---------------------------------------------------------------- annotations
		async function getAnnotations(args) {
			const m = await meta();
			const keys = keysArg(args.keys ?? args.key, 20);
			const limit = intArg(args.limit, 300, 1, 5000);
			const offset = intArg(args.offset, 0, 0, 1e9);
			const rows = await resolveKeys(keys, args.libraryID);
			if (!rows.length) throw new ToolError("Item not found");
			const ids = idList(rows.map(r => r.itemID));
			const params = [];
			let extra = "";
			if (args.query) {
				extra = ` AND (${m.sqlAnnText} LIKE ? ESCAPE '\\' OR ${m.sqlAnnComment} LIKE ? ESCAPE '\\')`;
				const p = "%" + escapeLike(env.normalize(String(args.query))) + "%";
				params.push(p, p);
			}
			const types = strArray(args.types, "types");
			if (types.length) {
				const tids = Object.entries(ANNOTATION_TYPES).filter(([, n]) => types.includes(n)).map(([i]) => +i);
				extra += ` AND AN.type IN (${idList(tids.length ? tids : [-1])})`;
			}
			const annRows = await q(
				"SELECT AN.itemID, I.key, AI.key AS attachmentKey, PI.key AS parentKey, AN.type, AN.text, AN.comment, AN.color, "
				+ "AN.pageLabel, AN.authorName, I.dateModified, I.libraryID, G.groupID, COUNT(*) OVER () AS total "
				+ "FROM itemAnnotations AN JOIN items I ON I.itemID=AN.itemID "
				+ "JOIN itemAttachments A ON A.itemID=AN.parentItemID JOIN items AI ON AI.itemID=A.itemID "
				+ "LEFT JOIN items PI ON PI.itemID=A.parentItemID LEFT JOIN groups G ON G.libraryID=I.libraryID "
				+ `WHERE (A.itemID IN (${ids}) OR A.parentItemID IN (${ids}) OR AN.itemID IN (${ids})) `
				+ "AND AN.itemID NOT IN (SELECT itemID FROM deletedItems) AND A.itemID NOT IN (SELECT itemID FROM deletedItems)"
				+ extra + " ORDER BY AN.parentItemID, AN.sortIndex LIMIT ? OFFSET ?",
				[...params, limit, offset],
				["itemID", "key", "attachmentKey", "parentKey", "type", "text", "comment", "color", "pageLabel",
					"authorName", "dateModified", "libraryID", "groupID", "total"],
				{ noCache: true }
			);
			const tagMap = new Map();
			if (annRows.length) {
				const tagRows = await q(
					"SELECT IT.itemID, T.name FROM itemTags IT JOIN tags T ON T.tagID=IT.tagID "
					+ `WHERE IT.itemID IN (${idList(annRows.map(a => a.itemID))})`,
					[], ["itemID", "name"], { noCache: true }
				);
				for (const t of tagRows) {
					if (!tagMap.has(t.itemID)) tagMap.set(t.itemID, []);
					tagMap.get(t.itemID).push(t.name);
				}
			}
			return {
				total: annRows.length ? annRows[0].total : 0,
				offset,
				annotations: annRows.map((a) => {
					const o = { key: a.key, attachmentKey: a.attachmentKey, type: ANNOTATION_TYPES[a.type] || String(a.type) };
					if (a.parentKey) o.parentKey = a.parentKey;
					if (a.pageLabel) o.page = a.pageLabel;
					if (a.text) o.text = a.text;
					if (a.comment) o.comment = a.comment;
					if (a.color) o.color = a.color;
					if (a.authorName) o.author = a.authorName;
					if (tagMap.has(a.itemID)) o.tags = tagMap.get(a.itemID);
					if (a.type === 3 || a.type === 4) {
						const p = env.annotationImagePath(a.libraryID, a.groupID, a.key);
						if (p && env.fileInfo(p).exists) o.imagePath = p;
					}
					o.dateModified = a.dateModified;
					return o;
				})
			};
		}

		// ---------------------------------------------------------------- search
		/**
		 * Query syntax:
		 *   words              all must match (anywhere in the chosen fields)
		 *   "exact phrase"     phrase match
		 *   a|b|"c d"          alternatives (synonyms) for one concept; also `a OR b`
		 *   -word / -"phrase"  exclude items whose metadata/notes match
		 */
		function parseQuery(query, opts = {}) {
			const chunks = String(query).match(/-?(?:"[^"]*"?|[^\s"])+/g) || [];
			const clauses = [];
			const excludes = [];
			let pendingOr = false;
			const unquotedCount = chunks.filter(c => !c.includes('"')).length;
			for (let raw of chunks) {
				if (raw === "OR" || raw === "|") { pendingOr = true; continue; }
				if (raw === "AND" || raw === "&&") continue;
				let neg = false;
				if (raw.length > 1 && raw.startsWith("-")) { neg = true; raw = raw.slice(1); }
				const alts = [];
				for (const part of raw.match(/"[^"]*"?|[^|]+/g) || []) {
					const quoted = part.startsWith('"');
					const text = env.normalize(part.replace(/"/g, "").trim());
					if (!text) continue;
					if (!quoted && !neg && STOPWORDS.has(text) && chunks.length > 1 && unquotedCount > 1) continue;
					alts.push({ text, quoted, match: quoted || opts.stem === false ? text : stem(text) });
				}
				if (!alts.length) continue;
				if (neg) excludes.push(...alts);
				else if (pendingOr && clauses.length) clauses[clauses.length - 1].push(...alts);
				else clauses.push(alts);
				pendingOr = false;
			}
			return { clauses, excludes };
		}

		// Word-start test on normalized text: "learn" fully matches "learning", "e-learning"; a
		// mid-word hit ("earn" in "learning") counts less. Short terms (<3) must match whole words.
		function matchQuality(text, term) {
			if (!text) return 0;
			const t = env.normalize(text);
			const idx = t.indexOf(term);
			if (idx === -1) return 0.5; // matched by SQL LIKE on a differently-folded form
			const re = term.length < 3
				? new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(term)}($|[^\\p{L}\\p{N}])`, "u")
				: new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(term)}`, "u");
			if (re.test(t)) return 1;
			return term.length < 3 ? 0 : 0.35;
		}

		// Returns Map(topLevelItemID -> {s: score, f: {group: weight}}) for one term
		async function termHits(term, groups, ctx) {
			const cacheKey = term.match + "\u0000" + [...groups].join(",");
			if (ctx.cache.has(cacheKey)) return ctx.cache.get(cacheKey);
			const m = await meta();
			const pattern = "%" + escapeLike(term.match) + "%";
			const hits = new Map();
			const add = (id, group, w) => {
				if (w <= 0 || id == null) return;
				let h = hits.get(id);
				if (!h) hits.set(id, h = { f: {} });
				if (!(h.f[group] >= w)) h.f[group] = w;
			};
			const jobs = [];

			const wantFields = ["title", "abstract", "publication", "other"].some(g => groups.has(g));
			if (wantFields) {
				jobs.push(q(
					"SELECT D.itemID, D.fieldID, V.value, "
					+ "(SELECT parentItemID FROM itemAttachments WHERE itemID=D.itemID) AS parent "
					+ `FROM itemDataValues V JOIN itemData D ON D.valueID=V.valueID WHERE ${m.sqlValue} LIKE ? ESCAPE '\\'`,
					[pattern], ["itemID", "fieldID", "value", "parent"]
				).then((rows) => {
					for (const r of rows) {
						const g = m.fieldGroup.get(r.fieldID);
						if (!g || !groups.has(g[0])) continue;
						const quality = matchQuality(r.value, term.match);
						if (r.parent != null) {
							// Title of a child attachment: weak signal for the parent
							add(r.parent, "attachmentTitle", W.attachmentTitle * quality);
							continue;
						}
						add(r.itemID, g[0], g[1] * quality);
						if (g[0] === "title" && g[1] === W.title) ctx.titles.set(r.itemID, r.value);
						else if (g[0] === "abstract") ctx.abstracts.set(r.itemID, r.value);
					}
				}));
			}
			if (groups.has("creators")) {
				jobs.push(q(
					"SELECT IC.itemID, C.lastName, C.firstName FROM creators C JOIN itemCreators IC ON IC.creatorID=C.creatorID "
					+ `WHERE ${m.sqlLast} LIKE ? ESCAPE '\\' OR ${m.sqlFirst} LIKE ? ESCAPE '\\'`,
					[pattern, pattern], ["itemID", "lastName", "firstName"]
				).then((rows) => {
					for (const r of rows) {
						add(r.itemID, "creators", Math.max(
							W.creatorsLast * matchQuality(r.lastName, term.match),
							W.creatorsFirst * matchQuality(r.firstName, term.match)
						));
					}
				}));
			}
			if (groups.has("tags")) {
				jobs.push(q(
					"SELECT COALESCE((SELECT A.parentItemID FROM itemAttachments A WHERE A.itemID=IT.itemID), "
					+ "(SELECT N.parentItemID FROM itemNotes N WHERE N.itemID=IT.itemID), "
					+ "(SELECT COALESCE(A2.parentItemID, A2.itemID) FROM itemAnnotations AN JOIN itemAttachments A2 ON A2.itemID=AN.parentItemID WHERE AN.itemID=IT.itemID), "
					+ "IT.itemID) AS top, T.name "
					+ `FROM tags T JOIN itemTags IT ON IT.tagID=T.tagID WHERE ${m.sqlTag} LIKE ? ESCAPE '\\'`,
					[pattern], ["top", "name"]
				).then((rows) => {
					for (const r of rows) {
						const exact = env.normalize(r.name) === term.text ? 1.3 : 1;
						add(r.top, "tags", W.tags * matchQuality(r.name, term.match) * exact);
					}
				}));
			}
			if (groups.has("notes")) {
				jobs.push((async () => {
					let clause = null;
					try {
						clause = env.noteMatchSQL ? await env.noteMatchSQL(term.match) : null;
					}
					catch (e) { clause = null; }
					const where = clause ? clause.sql : "(note LIKE ? ESCAPE '\\' OR title LIKE ? ESCAPE '\\')";
					const params = clause ? clause.params : [pattern, pattern];
					const rows = await q(
						`SELECT itemID, parentItemID, title FROM itemNotes WHERE ${where}`,
						params, ["itemID", "parentItemID", "title"], { noCache: true }
					);
					for (const r of rows) {
						if (r.parentItemID != null) {
							add(r.parentItemID, "notes", W.notes);
						}
						else {
							// Standalone note: its title is effectively its item title
							const tq = matchQuality(r.title, term.match);
							add(r.itemID, "notes", tq > 0.5 ? W.noteTitle * tq : W.notes);
						}
					}
				})());
			}
			if (groups.has("annotations")) {
				jobs.push(q(
					"SELECT DISTINCT COALESCE(A.parentItemID, A.itemID) AS top FROM itemAnnotations AN "
					+ "JOIN itemAttachments A ON A.itemID=AN.parentItemID "
					+ `WHERE ${m.sqlAnnText} LIKE ? ESCAPE '\\' OR ${m.sqlAnnComment} LIKE ? ESCAPE '\\'`,
					[pattern, pattern], ["top"]
				).then((rows) => {
					for (const r of rows) add(r.top, "annotations", W.annotations);
				}));
			}
			if (groups.has("fulltext") && term.match.length >= 3 && env.fulltextItemIDs) {
				jobs.push((async () => {
					let ids = null;
					try {
						ids = await env.fulltextItemIDs(term.match, ctx.libraryID);
					}
					catch (e) {
						ctx.warnings.add("Full-text index query failed: " + (e && e.message || e));
					}
					if (!ids || !ids.length) return;
					for (const part of chunk(ids, 5000)) {
						const rows = await q(
							`SELECT COALESCE(parentItemID, itemID) AS top FROM itemAttachments WHERE itemID IN (${idList(part)})`,
							[], ["top"], { noCache: true }
						);
						for (const r of rows) add(r.top, "fulltext", W.fulltext);
					}
				})());
			}
			await Promise.all(jobs);
			for (const h of hits.values()) {
				let s = 0;
				for (const k in h.f) s += h.f[k];
				h.s = s;
			}
			ctx.cache.set(cacheKey, hits);
			return hits;
		}

		// concepts: [["experiment","randomized","rct"], ["generative ai","chatgpt"], ...] or ["a|b", "c"]
		function conceptsArg(v) {
			if (v === undefined || v === null) return [];
			if (!Array.isArray(v)) throw new ToolError("'concepts' must be an array; each entry is a synonym list (array) or a 'a|b|c' string");
			return v.map((c) => {
				if (typeof c === "string") return c.split("|");
				if (Array.isArray(c) && c.every(x => typeof x === "string")) return c;
				throw new ToolError("Each concept must be an array of strings or a 'a|b|c' string");
			}).filter(c => c.length);
		}

		function groupsArg(v) {
			const list = strArray(v, "fields");
			if (!list.length) return new Set(ALL_FIELD_GROUPS);
			const bad = list.filter(g => !ALL_FIELD_GROUPS.includes(g));
			if (bad.length) throw new ToolError(`Unknown field group(s): ${bad.join(", ")}. Valid: ${ALL_FIELD_GROUPS.join(", ")}`);
			return new Set(list);
		}

		// SQL filter over items I (top-level, non-feed, optionally non-trashed + user filters)
		async function filterSQL(args, m) {
			const where = [
				"I.itemID NOT IN (SELECT itemID FROM itemAttachments WHERE parentItemID IS NOT NULL)",
				"I.itemID NOT IN (SELECT itemID FROM itemNotes WHERE parentItemID IS NOT NULL)",
				"I.itemID NOT IN (SELECT itemID FROM itemAnnotations)",
				"I.libraryID NOT IN (SELECT libraryID FROM libraries WHERE type='feed')"
			];
			const params = [];
			const info = {};
			if (!args.includeTrashed) where.push("I.itemID NOT IN (SELECT itemID FROM deletedItems)");
			if (args.libraryID != null) {
				where.push("I.libraryID=?");
				params.push(intArg(args.libraryID, 1, 0, 1e9));
			}
			const types = strArray(args.itemTypes, "itemTypes");
			if (types.length) {
				const tids = types.map((t) => {
					const id = m.typeID.get(t);
					if (id === undefined) {
						throw new ToolError(`Unknown item type '${t}'. Valid types: ${[...m.typeID.keys()].filter(x => x !== "annotation").sort().join(", ")}`);
					}
					return id;
				});
				where.push(`I.itemTypeID IN (${idList(tids)})`);
			}
			const excludeTypes = strArray(args.excludeItemTypes, "excludeItemTypes");
			if (excludeTypes.length) {
				const tids = excludeTypes.map(t => m.typeID.get(t)).filter(x => x !== undefined);
				if (tids.length) where.push(`I.itemTypeID NOT IN (${idList(tids)})`);
			}
			if (args.collection) {
				const scope = await collectionScope(args.collection, args.libraryID != null ? intArg(args.libraryID, 1, 0, 1e9) : null,
					args.includeSubcollections !== false);
				where.push(`I.itemID IN (SELECT itemID FROM collectionItems WHERE collectionID IN (${idList(scope.ids)}))`);
				info.collection = { key: scope.root.key, path: scope.root._path, collectionsSearched: scope.ids.length };
			}
			for (const tag of strArray(args.tags, "tags")) {
				// LIKE without wildcards = case-insensitive equality against the folded tag
				where.push(`I.itemID IN (SELECT IT.itemID FROM itemTags IT JOIN tags T ON T.tagID=IT.tagID WHERE ${m.sqlTag} LIKE ? ESCAPE '\\')`);
				params.push(escapeLike(env.normalize(tag)));
			}
			const yearExpr = `(SELECT CAST(SUBSTR(V.value,1,4) AS INTEGER) FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID `
				+ `WHERE D.itemID=I.itemID AND D.fieldID IN (${idList([...m.dateIDs])}) LIMIT 1)`;
			if (args.yearFrom != null) {
				where.push(`${yearExpr} >= ?`);
				params.push(intArg(args.yearFrom, 0, 0, 9999));
			}
			if (args.yearTo != null) {
				where.push(`${yearExpr} BETWEEN 1 AND ?`);
				params.push(intArg(args.yearTo, 9999, 0, 9999));
			}
			if (args.addedAfter) {
				const d = String(args.addedAfter);
				if (!/^\d{4}-\d{2}-\d{2}/.test(d)) throw new ToolError("addedAfter must be a date like 2024-01-31");
				where.push("I.dateAdded >= ?");
				params.push(d);
			}
			return { where: where.join(" AND "), params, yearExpr, info };
		}

		const SORTS = {
			dateAdded: "I.dateAdded DESC",
			dateModified: "I.dateModified DESC",
			year: "y DESC, I.dateAdded DESC",
			yearAsc: "y IS NULL, y ASC, I.dateAdded DESC",
			title: "t IS NULL, t COLLATE NOCASE ASC"
		};

		async function searchItems(args) {
			const m = await meta();
			const t0 = Date.now();
			const limit = intArg(args.limit, 25, 1, 200);
			const offset = intArg(args.offset, 0, 0, 1e9);
			let sort = args.sort || "relevance";
			if (sort !== "relevance" && !SORTS[sort]) throw new ToolError(`Unknown sort '${sort}'. Valid: relevance, ${Object.keys(SORTS).join(", ")}`);
			const groups = groupsArg(args.fields);
			if (args.fulltext === false) groups.delete("fulltext");
			const mode = ["all", "any", "best"].includes(args.mode) ? args.mode : "best";
			const parsed = parseQuery(args.query || "", { stem: args.stem });
			for (const concept of conceptsArg(args.concepts)) {
				const alts = concept.map((t) => {
					const text = env.normalize(t.trim());
					const quoted = /\s/.test(text);
					return { text, quoted, match: quoted || args.stem === false ? text : stem(text) };
				}).filter(a => a.text);
				if (alts.length) parsed.clauses.push(alts);
			}
			const filter = await filterSQL(args, m);
			const sumOpts = {
				includeAbstract: !!args.includeAbstract, includeTags: !!args.includeTags,
				abstractChars: intArg(args.abstractChars, 1500, 50, 100000)
			};
			const titleExpr = `(SELECT V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID `
				+ `WHERE D.itemID=I.itemID AND D.fieldID IN (${idList([...m.titleIDs])}) LIMIT 1)`;

			// ---- Browse mode (no query): pure SQL with ORDER BY/LIMIT
			if (!parsed.clauses.length) {
				if (sort === "relevance") sort = "dateAdded";
				const rows = await q(
					`SELECT I.itemID, ${filter.yearExpr} AS y, ${titleExpr} AS t, COUNT(*) OVER () AS total FROM items I `
					+ `WHERE ${filter.where} ORDER BY ${SORTS[sort]} LIMIT ? OFFSET ?`,
					[...filter.params, limit, offset], ["itemID", "y", "t", "total"], { noCache: true }
				);
				const total = rows.length ? rows[0].total : 0;
				return {
					total, offset, sort,
					...filter.info,
					items: await summaries(rows.map(r => r.itemID), sumOpts),
					ms: Date.now() - t0
				};
			}

			// ---- Query mode
			const ctx = {
				cache: new Map(), titles: new Map(), abstracts: new Map(), warnings: new Set(),
				libraryID: args.libraryID != null ? intArg(args.libraryID, 1, 0, 1e9) : null
			};
			const clauseHits = [];
			for (const alts of parsed.clauses) {
				const merged = new Map();
				const perAlt = await Promise.all(alts.map(a => termHits(a, groups, ctx)));
				perAlt.forEach((hits, i) => {
					for (const [id, h] of hits) {
						const cur = merged.get(id);
						if (!cur) merged.set(id, { best: h.s, sum: h.s, f: { ...h.f }, terms: [alts[i].text] });
						else {
							cur.best = Math.max(cur.best, h.s);
							cur.sum += h.s;
							cur.terms.push(alts[i].text);
							for (const k in h.f) if (!(cur.f[k] >= h.f[k])) cur.f[k] = h.f[k];
						}
					}
				});
				// Several synonyms of one concept hitting the same item is extra evidence, with diminishing returns
				for (const h of merged.values()) h.s = Math.min(h.best * 1.5, h.best + 0.3 * (h.sum - h.best));
				clauseHits.push(merged);
			}
			const excluded = new Set();
			if (parsed.excludes.length) {
				const exGroups = new Set([...groups].filter(g => g !== "fulltext"));
				for (const ex of parsed.excludes) {
					for (const id of (await termHits(ex, exGroups, ctx)).keys()) excluded.add(id);
				}
			}

			const n = clauseHits.length;
			// all: every concept must match. any: at least one. best (default): enough concepts to be
			// on-topic (all of 1-2, half of 3+), ranked so full matches lead.
			const minCoverage = mode === "all" ? n : mode === "any" ? 1 : (n <= 2 ? 1 : Math.ceil(n / 2));
			const scores = new Map();
			const counts = new Map();
			for (const ch of clauseHits) for (const id of ch.keys()) counts.set(id, (counts.get(id) || 0) + 1);
			let fullMatches = 0;
			for (const [id, c] of counts) {
				if (excluded.has(id) || c < minCoverage) continue;
				let s = 0;
				const matched = {};
				for (let i = 0; i < n; i++) {
					const h = clauseHits[i].get(id);
					if (!h) continue;
					s += h.s;
					matched[h.terms.join("|")] = Object.keys(h.f);
				}
				// Coverage dominates: an item hitting more concepts outranks a strong single-concept hit
				s += 10 * c + (c === n ? 15 : 0);
				scores.set(id, { s, matched, c });
			}
			// Phrase bonus: the whole (first-alternative) query appearing verbatim in title/abstract
			if (n > 1) {
				const phrase = parsed.clauses.map(a => a[0].text).join(" ");
				for (const [id, v] of scores) {
					const t = ctx.titles.get(id);
					if (t && env.normalize(t).includes(phrase)) v.s += 8;
					const ab = ctx.abstracts.get(id);
					if (ab && env.normalize(ab).includes(phrase)) v.s += 3;
				}
			}
			const rows = await candidateRows([...scores.keys()]);
			for (const r of rows) if (scores.get(r.itemID).c === n) fullMatches++;

			async function candidateRows(ids) {
				const out = [];
				for (const part of chunk(ids, 20000)) {
					out.push(...await q(
						`SELECT I.itemID, ${filter.yearExpr} AS y, I.dateAdded, I.dateModified, ${sort === "title" ? titleExpr : "NULL"} AS t `
						+ `FROM items I WHERE I.itemID IN (${idList(part)}) AND ${filter.where}`,
						filter.params, ["itemID", "y", "dateAdded", "dateModified", "t"], { noCache: true }
					));
				}
				return out;
			}

			const cmp = {
				relevance: (a, b) => scores.get(b.itemID).s - scores.get(a.itemID).s || (b.y || 0) - (a.y || 0),
				dateAdded: (a, b) => (b.dateAdded > a.dateAdded ? 1 : b.dateAdded < a.dateAdded ? -1 : 0),
				dateModified: (a, b) => (b.dateModified > a.dateModified ? 1 : b.dateModified < a.dateModified ? -1 : 0),
				year: (a, b) => (b.y || 0) - (a.y || 0),
				yearAsc: (a, b) => (a.y || 99999) - (b.y || 99999),
				title: (a, b) => TITLE_COLLATOR.compare(String(a.t || "￿"), String(b.t || "￿"))
			}[sort];
			rows.sort(cmp);
			const page = rows.slice(offset, offset + limit);
			const items = await summaries(page.map(r => r.itemID), {
				...sumOpts,
				extra: (id) => {
					const sc = scores.get(id);
					const o = { score: Math.round(sc.s * 10) / 10 };
					o.matched = sc.matched;
					return o;
				}
			});
			const result = {
				total: rows.length, fullMatches, offset, sort, mode,
				interpreted: {
					all: parsed.clauses.map(a => (a.length > 1 ? a.map(x => x.text) : a[0].text)),
					...(parsed.excludes.length ? { exclude: parsed.excludes.map(x => x.text) } : {})
				},
				...filter.info,
				items,
				ms: Date.now() - t0
			};
			if (n > 1 && fullMatches < Math.min(limit, rows.length)) {
				result.note = `${fullMatches} item(s) matched all ${n} concepts; the rest match some (see coverage). `
					+ "If recall matters, add more synonyms per concept, or filter (year/collection/type) and screen with includeAbstract.";
			}
			if (ctx.warnings.size) result.warnings = [...ctx.warnings];
			return result;
		}

		// ---------------------------------------------------------------- library info
		async function libraryInfo() {
			const libs = await libraries();
			const counts = await q(
				"SELECT I.libraryID, COUNT(*) AS n FROM items I WHERE "
				+ "I.itemID NOT IN (SELECT itemID FROM itemAttachments WHERE parentItemID IS NOT NULL) "
				+ "AND I.itemID NOT IN (SELECT itemID FROM itemNotes WHERE parentItemID IS NOT NULL) "
				+ "AND I.itemID NOT IN (SELECT itemID FROM itemAnnotations) "
				+ "AND I.itemID NOT IN (SELECT itemID FROM deletedItems) GROUP BY I.libraryID",
				[], ["libraryID", "n"]
			);
			const byLib = new Map(counts.map(c => [c.libraryID, c.n]));
			const [att] = await q(
				"SELECT COUNT(*) AS n, SUM(contentType='application/pdf') AS pdf FROM itemAttachments WHERE linkMode != 3 "
				+ "AND itemID NOT IN (SELECT itemID FROM deletedItems)", [], ["n", "pdf"]
			);
			return {
				...env.info(),
				libraries: libs.filter(l => l.type !== "feed").map(l => ({ ...l, topLevelItems: byLib.get(l.libraryID) || 0 })),
				fileAttachments: att ? { total: att.n, pdf: att.pdf || 0 } : null
			};
		}

		// ====================================================================================== writes
		//
		// Every change goes through env's write methods, which use Zotero's own object API (never SQL).
		// Changes are only allowed in My Library, only while the user has turned them on in Zotero, and
		// every change is appended to a change log.

		function requireWrites() {
			if (!env.writesEnabled || !env.writesEnabled()) throw new ToolError(WRITES_OFF);
			return env.userLibraryID ?? 1;
		}

		async function logChange(entry) {
			try {
				await env.appendChangeLog({ time: new Date().toISOString(), ...entry });
				return null;
			}
			catch (e) {
				return `The change was made, but it couldn't be written to the change log: ${e && e.message || e}`;
			}
		}

		// ---------------------------------------------------------------- attachments (add_item)
		// What a file really is, from its first bytes (never from the name the model gives): a PDF has
		// "%PDF-" in its first 1024 bytes; an EPUB is a zip, so it must also be named .epub.
		function sniffFileType(bytes, nameHint) {
			if (!bytes || !bytes.length) return null;
			const n = Math.min(bytes.length, 1024);
			let head = "";
			for (let i = 0; i < n; i++) head += String.fromCharCode(bytes[i]);
			if (head.indexOf("%PDF-") !== -1) return "application/pdf";
			if (bytes[0] === 0x50 && bytes[1] === 0x4B && bytes[2] === 3 && bytes[3] === 4 && /\.epub$/i.test(nameHint || "")) {
				return "application/epub+zip";
			}
			return null;
		}

		const PRIVATE_V4 = /^(0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|22[4-9]\.|2[3-5]\d\.)/;

		// A link the plugin may download: http(s) to a public-looking host. Refuses this computer, private
		// networks, bare intranet names and links with embedded logins. (A public name that later resolves
		// to a private address can't be caught here.)
		function publicHttpUrl(value) {
			let u;
			try { u = new URL(String(value)); }
			catch (e) { throw new ToolError(`Not a valid link: ${String(value).slice(0, 200)}`); }
			if (u.protocol !== "http:" && u.protocol !== "https:") throw new ToolError("Attachment links must start with http:// or https://");
			if (u.username || u.password) throw new ToolError("Attachment links can't contain a username or password");
			const host = u.hostname.toLowerCase().replace(/\.$/, "");
			const v6 = host.startsWith("[") ? host.slice(1, -1) : null;
			const privateHost = v6 !== null
				? (v6 === "::" || v6 === "::1" || /^f[cd]/.test(v6) || /^fe[89ab]/.test(v6) || v6.startsWith("::ffff:"))
				: (PRIVATE_V4.test(host) || host === "localhost" || /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host)
					|| !host.includes("."));
			if (privateHost) throw new ToolError("Attachment links must point to a public website, not this computer or a private network. "
				+ "Save the file to disk and pass its `path` instead.");
			return u;
		}

		// Checks every attachment of one item before anything is written, so a bad file adds nothing.
		async function prepareAttachments(raw) {
			if (raw == null) return [];
			if (!Array.isArray(raw)) throw new ToolError("'attachments' must be an array");
			if (raw.length > MAX_ATTACHMENTS_PER_ITEM) throw new ToolError(`At most ${MAX_ATTACHMENTS_PER_ITEM} attachments per item`);
			if (raw.length && (typeof env.fileHead !== "function" || typeof env.attachFile !== "function")) {
				throw new ToolError("Attachments aren't supported here");
			}
			const out = [];
			for (const a of raw) {
				if (!a || typeof a !== "object" || Array.isArray(a)) throw new ToolError("Each attachment must be an object with a `path` or a `url`");
				const hasPath = a.path != null && a.path !== "";
				const hasUrl = a.url != null && a.url !== "";
				if (hasPath === hasUrl) throw new ToolError("Each attachment needs exactly one of `path` (a file on this computer) or `url`");
				const title = textArg(a.title, "attachment title", 250);
				if (hasUrl) {
					out.push({ source: "url", url: publicHttpUrl(a.url).href, title });
					continue;
				}
				const p = textArg(a.path, "attachment path", 1000);
				if (!/^([A-Za-z]:[\\/]|\/(?![\\/]))/.test(p)) {
					throw new ToolError(`Attachment path must be an absolute path on this computer (like C:\\Users\\me\\Downloads\\paper.pdf), not a network share or link: ${p.slice(0, 200)}`);
				}
				const info = await env.fileHead(p, 1024);
				if (!info || !info.exists) throw new ToolError(`File not found: ${p}`);
				if (!info.isFile) throw new ToolError(`Not a file: ${p}`);
				if (!info.size) throw new ToolError(`The file is empty: ${p}`);
				if (info.size > MAX_ATTACH_BYTES) {
					throw new ToolError(`The file is too large (${Math.round(info.size / 1048576)} MB; the limit is ${MAX_ATTACH_BYTES / 1048576} MB): ${p}`);
				}
				const contentType = sniffFileType(info.bytes, p);
				if (!contentType) throw new ToolError(`Only PDF and EPUB files can be attached, and this one isn't either: ${p}`);
				out.push({ source: "path", path: p, title, contentType });
			}
			return out;
		}

		const attachmentTitle = (contentType) => contentType === "application/epub+zip" ? "Full Text EPUB" : "Full Text PDF";

		// Runs after the item exists. A failure here never undoes the item; it is reported per file.
		async function attachAll(specs, libraryID, parentKey) {
			const results = [];
			for (const a of specs) {
				let temp = null;
				try {
					let path = a.path;
					let contentType = a.contentType;
					if (a.source === "url") {
						const dl = await env.downloadToTemp(a.url, { maxBytes: MAX_ATTACH_BYTES, timeout: 120000 });
						temp = dl.path;
						path = dl.path;
						const info = await env.fileHead(path, 1024);
						contentType = sniffFileType(info && info.bytes, new URL(a.url).pathname);
						if (!contentType) {
							results.push({ status: "error", source: "url", url: a.url,
								error: "The link didn't return a PDF or EPUB (it may be a web page or need a login), so nothing was attached." });
							continue;
						}
					}
					const res = await env.attachFile({ libraryID, parentKey, path, title: a.title || attachmentTitle(contentType), contentType, owned: a.source === "url" });
					results.push({ status: "attached", key: res.key, contentType: res.contentType || contentType, source: a.source,
						...(a.source === "url" ? { url: a.url } : { path: a.path }) });
				}
				catch (e) {
					results.push({ status: "error", source: a.source, ...(a.url ? { url: a.url } : { path: a.path }),
						error: String(e && e.message || e).slice(0, 300) });
				}
				finally {
					if (temp) { try { await env.removeFile(temp); } catch (e) { /* temp file; ignore */ } }
				}
			}
			return results;
		}

		function textArg(v, name, max, { required = false } = {}) {
			if (v === undefined || v === null || v === "") {
				if (required) throw new ToolError(`'${name}' is required`);
				return null;
			}
			if (typeof v === "number") v = String(v);
			if (typeof v !== "string") throw new ToolError(`'${name}' must be a string`);
			const s = v.replace(NON_PRINTING, "");
			if (s.length > max) throw new ToolError(`'${name}' is too long (${s.length} characters; the limit is ${max})`);
			return s;
		}

		// Items that may be changed: in My Library and not in the trash. Returns key -> row, plus
		// per-key problems.
		async function writableItems(keys, libraryID) {
			const m = await meta();
			const rows = await resolveKeys(keys, libraryID);
			const byKey = new Map();
			const problems = new Map();
			for (const key of keys) {
				const r = rows.find(x => x.key === key);
				if (!r) problems.set(key, "Item not found in My Library (changes are only allowed there)");
				else if (r.trashed) problems.set(key, "Item is in the trash");
				else byKey.set(key, { ...r, type: m.typeName.get(r.itemTypeID) });
			}
			return { byKey, problems };
		}

		const NOT_REGULAR = new Set(["note", "attachment", "annotation"]);

		async function oneRegularItem(key, libraryID) {
			const { byKey, problems } = await writableItems([key], libraryID);
			if (problems.has(key)) throw new ToolError(`${key}: ${problems.get(key)}`);
			const r = byKey.get(key);
			if (NOT_REGULAR.has(r.type)) throw new ToolError(`${key} is a ${r.type}, not a regular item`);
			return r;
		}

		// Valid fields, base-field mappings and creator types for an item type (cached)
		const typeInfoCache = new Map();
		async function typeInfo(itemTypeID) {
			if (typeInfoCache.has(itemTypeID)) return typeInfoCache.get(itemTypeID);
			const fields = await q("SELECT fieldID FROM itemTypeFieldsCombined WHERE itemTypeID=?", [itemTypeID], ["fieldID"]);
			const base = await q("SELECT baseFieldID, fieldID FROM baseFieldMappingsCombined WHERE itemTypeID=?", [itemTypeID], ["baseFieldID", "fieldID"]);
			const creators = await q("SELECT creatorTypeID, primaryField FROM itemTypeCreatorTypes WHERE itemTypeID=?", [itemTypeID], ["creatorTypeID", "primaryField"]);
			const info = {
				fields: new Set(fields.map(r => r.fieldID)),
				base: new Map(base.map(r => [r.baseFieldID, r.fieldID])),
				creatorTypes: new Set(creators.map(r => r.creatorTypeID)),
				primaryCreatorType: (creators.find(r => r.primaryField) || creators[0] || {}).creatorTypeID
			};
			typeInfoCache.set(itemTypeID, info);
			return info;
		}

		// Field name as given -> the item type's own field name (e.g. publicationTitle -> bookTitle for a
		// book section), or null if the type has no such field
		function fieldForType(m, info, name) {
			const id = m.fieldID.get(name);
			if (id === undefined) return { unknown: true };
			if (info.fields.has(id)) return { name };
			if (info.base.has(id)) return { name: m.fieldName.get(info.base.get(id)) };
			return { name: null };
		}

		function validFieldNames(m, info) {
			return [...info.fields].map(id => m.fieldName.get(id)).filter(Boolean).sort().join(", ");
		}

		async function prepareCreators(list, itemTypeID) {
			if (list === undefined || list === null) return null;
			if (!Array.isArray(list)) throw new ToolError("'creators' must be an array");
			if (list.length > 100) throw new ToolError("At most 100 creators");
			const m = await meta();
			const info = await typeInfo(itemTypeID);
			const byName = new Map([...m.creatorType].map(([id, name]) => [name, id]));
			return list.map((c, i) => {
				if (!c || typeof c !== "object") throw new ToolError(`creators[${i}] must be an object`);
				const type = c.creatorType || m.creatorType.get(info.primaryCreatorType) || "author";
				const typeID = byName.get(type);
				if (typeID === undefined || !info.creatorTypes.has(typeID)) {
					throw new ToolError(`creators[${i}]: '${type}' is not a valid creator type for a ${m.typeName.get(itemTypeID)}. Valid: `
						+ [...info.creatorTypes].map(id => m.creatorType.get(id)).join(", "));
				}
				const name = textArg(c.name, `creators[${i}].name`, 255);
				const last = textArg(c.lastName, `creators[${i}].lastName`, 255);
				const first = textArg(c.firstName, `creators[${i}].firstName`, 255);
				if (name && name.trim()) return { name: name.trim(), creatorType: type };
				if (!last || !last.trim()) throw new ToolError(`creators[${i}] needs lastName (and firstName), or name for an organisation`);
				return { firstName: (first || "").trim(), lastName: last.trim(), creatorType: type };
			});
		}

		// Model-supplied metadata -> { itemType, fields, creators }, checked against Zotero's schema
		async function prepareMetadata(md) {
			if (!md || typeof md !== "object" || Array.isArray(md)) throw new ToolError("'metadata' must be an object of Zotero fields");
			const m = await meta();
			const itemType = md.itemType || "journalArticle";
			const itemTypeID = m.typeID.get(itemType);
			if (itemTypeID === undefined || NOT_REGULAR.has(itemType)) {
				throw new ToolError(`Unknown item type '${itemType}'. Valid types: ${[...m.typeID.keys()].filter(t => !NOT_REGULAR.has(t)).sort().join(", ")}`);
			}
			const info = await typeInfo(itemTypeID);
			const fields = {};
			const bad = [];
			for (const [k, v] of Object.entries(md)) {
				if (k === "itemType" || k === "creators") continue;
				const value = textArg(v, `metadata.${k}`, MAX_FIELD_CHARS);
				if (value === null || !value.trim()) continue;
				const f = fieldForType(m, info, k);
				if (!f.name) bad.push(k);
				else fields[f.name] = value.trim();
			}
			if (bad.length) {
				throw new ToolError(`Not valid for a ${itemType}: ${bad.join(", ")}. Nothing was added. Valid fields: ${validFieldNames(m, info)}`);
			}
			if (![...Object.keys(fields)].some(k => m.titleIDs.has(m.fieldID.get(k)))) {
				throw new ToolError("'metadata' needs a title");
			}
			return { itemType, itemTypeID, fields, creators: await prepareCreators(md.creators, itemTypeID) || [] };
		}

		// ---------------------------------------------------------------- duplicates
		async function itemByFieldMatch(libraryID, clauses) {
			const m = await meta();
			const where = [];
			const params = [libraryID];
			for (const [field, op, value] of clauses) {
				const [fid] = m.ids(field);
				if (fid === undefined) continue;
				where.push(op === "=" ? "(D.fieldID=? AND LOWER(V.value)=?)" : "(D.fieldID=? AND LOWER(V.value) LIKE ? ESCAPE '\\')");
				params.push(fid, op === "=" ? value.toLowerCase() : "%" + escapeLike(value.toLowerCase()) + "%");
			}
			if (!where.length) return null;
			const rows = await q(
				"SELECT I.itemID FROM items I JOIN itemData D ON D.itemID=I.itemID JOIN itemDataValues V ON V.valueID=D.valueID "
				+ "WHERE I.libraryID=? AND I.itemID NOT IN (SELECT itemID FROM deletedItems) AND (" + where.join(" OR ") + ") LIMIT 1",
				params, ["itemID"], { noCache: true }
			);
			return rows.length ? rows[0].itemID : null;
		}

		async function itemByISBN(libraryID, isbn13) {
			const m = await meta();
			const [fid] = m.ids("ISBN");
			if (fid === undefined) return null;
			const rows = await q(
				"SELECT I.itemID, V.value FROM items I JOIN itemData D ON D.itemID=I.itemID JOIN itemDataValues V ON V.valueID=D.valueID "
				+ "WHERE I.libraryID=? AND D.fieldID=? AND I.itemID NOT IN (SELECT itemID FROM deletedItems)",
				[libraryID, fid], ["itemID", "value"], { noCache: true }
			);
			const hit = rows.find(r => isbnsIn(r.value).includes(isbn13));
			return hit ? hit.itemID : null;
		}

		// An item already in the library with this identifier, as a short summary, or null
		async function existingItem(libraryID, { DOI, ISBN, arXiv, PMID }) {
			let id = null;
			if (DOI) id = await itemByFieldMatch(libraryID, [["DOI", "=", DOI], ["extra", "like", `doi: ${DOI}`]]);
			if (!id && arXiv) {
				id = await itemByFieldMatch(libraryID, [["DOI", "=", `10.48550/arxiv.${arXiv}`], ["extra", "like", `arxiv: ${arXiv}`],
					["url", "like", `arxiv.org/abs/${arXiv}`]]);
			}
			if (!id && PMID) id = await itemByFieldMatch(libraryID, [["extra", "like", `pmid: ${PMID}`]]);
			if (!id && ISBN) {
				const isbn = isbnsIn(ISBN)[0];
				if (isbn) id = await itemByISBN(libraryID, isbn);
			}
			if (!id) return null;
			const [s] = await summaries([id], {});
			return s || null;
		}

		// ---------------------------------------------------------------- add_note
		async function addNote(args) {
			const libraryID = requireWrites();
			const [key] = keysArg(args.key, 1);
			const text = textArg(args.text, "text", MAX_NOTE_CHARS, { required: true });
			const format = args.format || "markdown";
			if (format !== "markdown" && format !== "text") throw new ToolError("'format' must be 'markdown' or 'text'");
			await oneRegularItem(key, libraryID);
			const html = format === "text" ? textToHtml(text) : markdownToHtml(text);
			if (!html.trim()) throw new ToolError("The note is empty");
			const res = await env.createNote({ libraryID, parentKey: key, html });
			const warning = await logChange({ tool: "add_note", parentKey: key, noteKey: res.key });
			return { added: true, noteKey: res.key, parentKey: key, ...(warning ? { warning } : {}) };
		}

		// ---------------------------------------------------------------- organize_items
		function tagsArg(v, name) {
			const tags = [];
			for (const t of strArray(v, name)) {
				const s = t.replace(NON_PRINTING, "").replace(/\s+/g, " ").trim();
				if (!s) continue;
				if (s.length > MAX_TAG_CHARS) throw new ToolError(`Tag is too long (limit ${MAX_TAG_CHARS} characters): ${s.slice(0, 40)}…`);
				if (!tags.includes(s)) tags.push(s);
			}
			if (tags.length > 20) throw new ToolError(`At most 20 tags per call`);
			return tags;
		}

		// Reuse the library's existing spelling when a tag differs only in case ("Machine learning" vs
		// "machine learning"), so the model doesn't create near-duplicate tags. Returns tags to use.
		async function settleTags(libraryID, tags) {
			if (!tags.length) return { tags, newTags: [], respelled: [] };
			const rows = await q(
				"SELECT DISTINCT T.name FROM tags T JOIN itemTags IT ON IT.tagID=T.tagID JOIN items I ON I.itemID=IT.itemID "
				+ `WHERE I.libraryID=? AND T.name COLLATE NOCASE IN (${tags.map(() => "?").join(",")})`,
				[libraryID, ...tags], ["name"], { noCache: true }
			);
			const existing = rows.map(r => r.name);
			const out = [];
			const newTags = [];
			const respelled = [];
			for (const t of tags) {
				if (existing.includes(t)) out.push(t);
				else {
					const same = existing.find(e => e.toLowerCase() === t.toLowerCase());
					if (same) { out.push(same); respelled.push({ given: t, used: same }); }
					else { out.push(t); newTags.push(t); }
				}
			}
			return { tags: [...new Set(out)], newTags, respelled };
		}

		async function resolveCollections(values, libraryID) {
			const list = strArray(values, "addToCollections").map(s => s.trim()).filter(Boolean);
			if (list.length > 10) throw new ToolError("At most 10 collections per call");
			const out = [];
			for (const v of list) {
				const { root } = await collectionScope(v, libraryID, false);
				if (!out.some(c => c.key === root.key)) out.push({ key: root.key, path: root._path });
			}
			return out;
		}

		async function childItemIDs(ids) {
			if (!ids.length) return new Set();
			const list = idList(ids);
			const rows = await q(
				`SELECT itemID FROM itemNotes WHERE parentItemID IS NOT NULL AND itemID IN (${list}) `
				+ `UNION SELECT itemID FROM itemAttachments WHERE parentItemID IS NOT NULL AND itemID IN (${list})`,
				[], ["itemID"], { noCache: true }
			);
			return new Set(rows.map(r => r.itemID));
		}

		async function organizeItems(args) {
			const libraryID = requireWrites();
			const keys = keysArg(args.keys ?? args.key, 50);
			const settled = await settleTags(libraryID, tagsArg(args.addTags, "addTags"));
			const collections = await resolveCollections(args.addToCollections, libraryID);
			if (!settled.tags.length && !collections.length) throw new ToolError("Give addTags and/or addToCollections");

			const { byKey, problems } = await writableItems(keys, libraryID);
			const children = await childItemIDs([...byKey.values()].map(r => r.itemID));
			const ops = [];
			for (const [key, r] of byKey) {
				if (r.type === "annotation") { problems.set(key, "Annotations can't be tagged or filed here"); continue; }
				const isChild = children.has(r.itemID);
				if (isChild && !settled.tags.length) { problems.set(key, "Child notes and attachments can't be added to collections"); continue; }
				ops.push({ key, tags: settled.tags, collectionKeys: isChild ? [] : collections.map(c => c.key), isChild });
			}
			const results = ops.length ? await env.organizeItems({ libraryID, ops }) : [];
			const byResult = new Map(results.map(r => [r.key, r]));
			const items = keys.map((key) => {
				if (problems.has(key)) return { key, error: problems.get(key) };
				const r = byResult.get(key) || { tagsAdded: [], collectionsAdded: [] };
				const op = ops.find(o => o.key === key);
				const o = { key, tagsAdded: r.tagsAdded, collectionsAdded: r.collectionsAdded };
				if (op.isChild && collections.length) o.note = "Child item: tags added, but it can't be added to collections";
				return o;
			});
			const changed = items.filter(i => (i.tagsAdded && i.tagsAdded.length) || (i.collectionsAdded && i.collectionsAdded.length));
			const warning = changed.length ? await logChange({ tool: "organize_items", items: changed.map(({ key, tagsAdded, collectionsAdded }) => ({ key, tagsAdded, collectionsAdded })) }) : null;
			const out = { items, collections };
			if (settled.newTags.length) out.newTags = settled.newTags;
			if (settled.respelled.length) out.usedExistingSpelling = settled.respelled;
			if (warning) out.warning = warning;
			return out;
		}

		// ---------------------------------------------------------------- add_item
		function identifierFields(json) {
			const out = {};
			if (json.DOI) { const id = parseIdentifier(json.DOI); if (id && id.type === "DOI") out.DOI = id.value; }
			if (json.ISBN) out.ISBN = json.ISBN;
			return out;
		}

		function describeTranslated(json) {
			const creators = (json.creators || []).slice(0, 3).map(c => c.lastName || c.name).filter(Boolean);
			const o = { itemType: json.itemType, title: json.title || null };
			if (creators.length) o.creators = creators.join(", ") + ((json.creators || []).length > 3 ? " et al." : "");
			if (json.date) o.date = json.date;
			if (json.publicationTitle) o.publication = json.publicationTitle;
			if (json.DOI) o.doi = json.DOI;
			return o;
		}

		function dupQuery(id) {
			if (id.type === "DOI" || id.type === "SSRN") return { DOI: id.query.DOI };
			if (id.type === "arXiv") return { arXiv: id.value };
			if (id.type === "PMID") return { PMID: id.value };
			return { ISBN: id.value };
		}

		async function addOneItem(spec, shared, libraryID) {
			if (!spec || typeof spec !== "object" || Array.isArray(spec)) throw new ToolError("Each entry of 'items' must be an object");
			const m = await meta();
			const prepared = spec.metadata != null ? await prepareMetadata(spec.metadata) : null;
			const expectedTitle = textArg(spec.title, "title", 2000)
				|| (prepared ? Object.entries(prepared.fields).find(([k]) => m.titleIDs.has(m.fieldID.get(k)))?.[1] : null);
			const note = textArg(spec.note, "note", MAX_NOTE_CHARS);
			const attachSpecs = await prepareAttachments(spec.attachments);

			// Identifiers: the one given, else any DOI / ISBN in the metadata
			const ids = [];
			if (spec.identifier != null && spec.identifier !== "") {
				const id = parseIdentifier(spec.identifier);
				if (!id) {
					return { status: "error", identifier: String(spec.identifier), error: "Not a recognisable DOI, ISBN, arXiv ID, PMID or SSRN ID. Nothing was added." };
				}
				ids.push(id);
			}
			else if (prepared) {
				for (const f of ["DOI", "ISBN"]) {
					const id = prepared.fields[f] && parseIdentifier(prepared.fields[f]);
					if (id) ids.push(id);
				}
			}
			if (!ids.length && !prepared) throw new ToolError("Each item needs an 'identifier' or 'metadata'");

			const label = (id) => `${id.type} ${id.value}`;
			if (!shared.allowDuplicate) {
				for (const id of ids) {
					const dup = await existingItem(libraryID, dupQuery(id));
					if (dup) return { status: "alreadyInLibrary", identifier: label(id), item: dup };
				}
			}

			// 1. Look each identifier up with Zotero's translators
			let saved = null;
			let source = null;
			const misses = [];
			for (const id of ids) {
				const res = await env.lookupIdentifier(id.query);
				if (res.status === "found") {
					const json = res.items[0];
					if (expectedTitle && !titlesMatch(expectedTitle, json.title, env.normalize)) {
						return {
							status: "titleMismatch",
							identifier: label(id),
							expectedTitle,
							identifierResolvesTo: describeTranslated(json),
							titleSimilarity: Math.round((titleSimilarity(expectedTitle, json.title, env.normalize) || 0) * 100) / 100,
							message: "Nothing was added: this identifier belongs to a different work than the title you gave. Check the identifier, "
								+ "or call again with the correct one, or with no identifier and full metadata."
						};
					}
					if (!shared.allowDuplicate) {
						const dup = await existingItem(libraryID, identifierFields(json));
						if (dup) return { status: "alreadyInLibrary", identifier: label(id), item: dup };
					}
					const keys = await env.saveTranslated({ libraryID, item: json, collectionKeys: shared.collections.map(c => c.key) });
					saved = { key: keys[0], identifier: label(id) };
					source = "lookup";
					break;
				}
				if (res.status === "error") {
					return { status: "lookupFailed", identifier: label(id), error: res.error,
						message: "Nothing was added: the lookup failed for a reason other than 'not found' (for example, no network). Try again later." };
				}
				// Not found: is the network up, and for a DOI, is it registered at all?
				const doiState = await env.doiStatus(id.query.DOI || "10.1000/1");
				if (doiState === "unreachable") {
					return { status: "lookupFailed", identifier: label(id),
						message: "Nothing was added: the lookup services couldn't be reached. Check the network and try again." };
				}
				misses.push({ id, doiRegistered: id.query.DOI ? doiState === "registered" : undefined });
			}

			// 2. Fall back to the model's own metadata
			if (!saved) {
				if (!prepared) {
					return {
						status: "notFound",
						identifier: misses.map(x => label(x.id)).join(", "),
						...(misses.some(x => x.doiRegistered === false) ? { doiRegistered: false } : {}),
						message: "No lookup service knows this identifier, so nothing was added. To add the item anyway, call again with "
							+ "`metadata` (it will be tagged \"" + LLM_DATA_TAG + "\")."
					};
				}
				const fields = { ...prepared.fields };
				const extra = [];
				for (const x of misses) {
					// Keep a DOI only if doi.org knows it; otherwise it may be wrong, so record it in Extra instead
					if (x.id.query.DOI && !x.doiRegistered) {
						if (fields.DOI && parseIdentifier(fields.DOI)?.value === x.id.query.DOI) delete fields.DOI;
						extra.push(`DOI from LLM data, not found at doi.org: ${x.id.query.DOI}`);
					}
					else if (x.id.query.DOI && !fields.DOI && (await typeInfo(prepared.itemTypeID)).fields.has(m.fieldID.get("DOI"))) {
						fields.DOI = x.id.query.DOI;
					}
				}
				// A journal article with no DOI from the model at all (common for older articles): say so in Extra
				const modelGaveDOI = !!prepared.fields.DOI || misses.some(x => x.id.query.DOI)
					|| /^\s*doi\s*:/im.test(prepared.fields.extra || "");
				if (prepared.itemType === "journalArticle" && !modelGaveDOI) extra.push(NO_DOI_NOTE);
				if (extra.length) fields.extra = [fields.extra, ...extra].filter(Boolean).join("\n");
				const res = await env.createItem({
					libraryID,
					itemType: prepared.itemType,
					fields,
					creators: prepared.creators,
					tags: [LLM_DATA_TAG],
					collectionKeys: shared.collections.map(c => c.key)
				});
				saved = { key: res.key, extraNotes: extra };
				source = "llmData";
			}

			const out = { status: "added", key: saved.key, source };
			if (saved.identifier) out.identifier = saved.identifier;
			if (source === "llmData") {
				out.tagged = LLM_DATA_TAG;
				if (misses.length) out.lookupMisses = misses.map(x => label(x.id));
				if (saved.extraNotes.length) out.extraNotes = saved.extraNotes;
			}
			if (shared.tags.length) {
				const [r] = await env.organizeItems({ libraryID, ops: [{ key: saved.key, tags: shared.tags, collectionKeys: [] }] });
				out.tagsAdded = r ? r.tagsAdded : [];
			}
			if (note) {
				const html = markdownToHtml(note);
				if (html.trim()) out.noteKey = (await env.createNote({ libraryID, parentKey: saved.key, html })).key;
			}
			if (attachSpecs.length) out.attachments = await attachAll(attachSpecs, libraryID, saved.key);
			const gaveFile = (out.attachments || []).some(a => a.status === "attached");
			if (shared.findPDF && !gaveFile) {
				try {
					out.pdf = await env.findFile({ libraryID, key: saved.key, triedDuringImport: source === "lookup" });
				}
				catch (e) {
					out.pdf = { status: "error", error: String(e && e.message || e) };
				}
			}
			const [summary] = await summaries([await itemIDForKey(libraryID, saved.key)].filter(Boolean), {});
			if (summary) out.item = summary;
			return out;
		}

		async function itemIDForKey(libraryID, key) {
			const rows = await resolveKeys([key], libraryID);
			return rows.length ? rows[0].itemID : null;
		}

		async function addItem(args) {
			const libraryID = requireWrites();
			let specs;
			if (args.items != null) {
				if (!Array.isArray(args.items) || !args.items.length) throw new ToolError("'items' must be a non-empty array");
				if (args.items.length > 10) throw new ToolError("At most 10 items per call");
				if (["identifier", "metadata", "title", "note", "attachments"].some(k => args[k] != null)) {
					throw new ToolError("Give either 'items' or a single item's identifier/metadata/title/note, not both");
				}
				specs = args.items;
			}
			else {
				if ((args.identifier == null || args.identifier === "") && args.metadata == null) {
					throw new ToolError("Give an 'identifier' (preferred) or 'metadata', or several items in 'items'");
				}
				specs = [{ identifier: args.identifier, title: args.title, metadata: args.metadata, note: args.note, attachments: args.attachments }];
			}
			const shared = {
				collections: await resolveCollections(args.collections, libraryID),
				tags: (await settleTags(libraryID, tagsArg(args.tags, "tags"))).tags,
				allowDuplicate: args.allowDuplicate === true,
				findPDF: args.findPDF !== false
			};
			const results = [];
			for (const spec of specs) {
				try {
					const r = await addOneItem(spec, shared, libraryID);
						if (r.status !== "added" && spec && Array.isArray(spec.attachments) && spec.attachments.length) {
							r.attachments = "Not attached: no item was added.";
						}
						results.push(r);
				}
				catch (e) {
					if (!(e instanceof ToolError)) throw e;
					results.push({ status: "error", error: e.message });
				}
			}
			const added = results.filter(r => r.status === "added");
			const warning = added.length ? await logChange({
				tool: "add_item",
				items: added.map(r => ({ key: r.key, source: r.source, identifier: r.identifier || null, noteKey: r.noteKey || null,
					...(r.attachments ? { attachments: r.attachments.map(a => ({ status: a.status, key: a.key || null, ...(a.url ? { url: a.url } : { path: a.path }) })) } : {}) })),
				collections: shared.collections.map(c => c.key),
				tags: shared.tags
			}) : null;
			const out = { added: added.length, results };
			if (warning) out.warning = warning;
			return out;
		}

		// ---------------------------------------------------------------- update_fields
		async function updateFields(args) {
			const libraryID = requireWrites();
			const m = await meta();
			const [key] = keysArg(args.key, 1);
			const r = await oneRegularItem(key, libraryID);
			const info = await typeInfo(r.itemTypeID);
			const overwrite = args.overwrite === true;
			const given = args.fields == null ? {} : args.fields;
			if (typeof given !== "object" || Array.isArray(given)) throw new ToolError("'fields' must be an object of field names and values");
			const creators = await prepareCreators(args.creators, r.itemTypeID);
			if (!Object.keys(given).length && !creators) throw new ToolError("Give 'fields' and/or 'creators'");
			if (Object.keys(given).length > 40) throw new ToolError("At most 40 fields per call");

			const current = new Map((await q(
				"SELECT D.fieldID, V.value FROM itemData D JOIN itemDataValues V ON V.valueID=D.valueID WHERE D.itemID=?",
				[r.itemID], ["fieldID", "value"], { noCache: true }
			)).map(x => [m.fieldName.get(x.fieldID), x.value]));
			const shown = (name, v) => (v != null && m.dateIDs.has(m.fieldID.get(name)) ? parseMultipartDate(v).str : v);

			const changes = {};
			const unchanged = [];
			const conflicts = [];
			const bad = [];
			for (const [k, v] of Object.entries(given)) {
				const value = v === null ? "" : textArg(v, `fields.${k}`, MAX_FIELD_CHARS) ?? "";
				const f = fieldForType(m, info, k);
				if (!f.name) { bad.push(k); continue; }
				const cur = shown(f.name, current.get(f.name)) ?? "";
				if (cur === value.trim()) { unchanged.push(f.name); continue; }
				if (cur !== "" && !overwrite) conflicts.push(`${f.name} (now: ${JSON.stringify(truncate(cur, 120))})`);
				changes[f.name] = value.trim();
			}
			if (bad.length) throw new ToolError(`Not valid for a ${r.type}: ${bad.join(", ")}. Nothing was changed. Valid fields: ${validFieldNames(m, info)}`);
			if (creators) {
				const [{ n }] = await q("SELECT COUNT(*) AS n FROM itemCreators WHERE itemID=?", [r.itemID], ["n"], { noCache: true });
				if (n && !overwrite) conflicts.push(`creators (now: ${n})`);
			}
			if (conflicts.length) {
				throw new ToolError(`These already have values: ${conflicts.join("; ")}. Nothing was changed. To replace them, call again with overwrite: true.`);
			}
			if (!Object.keys(changes).length && !creators) return { key, changed: {}, unchanged };

			const res = await env.updateItem({ libraryID, key, fields: changes, creators });
			const warning = await logChange({ tool: "update_fields", key, changed: res.changed, ...(res.creators ? { creators: res.creators } : {}) });
			const out = { key, changed: res.changed };
			if (res.creators) out.creators = { before: res.creators.before.length, after: res.creators.after.length };
			if (unchanged.length) out.unchanged = unchanged;
			if (warning) out.warning = warning;
			return out;
		}

		// ======================================================================================
		const RO ={ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
		const keysSchema = {
			oneOf: [
				{ type: "string", description: "8-character Zotero item key" },
				{ type: "array", items: { type: "string" }, maxItems: 50 }
			]
		};

		const definitions = [
			{
				name: "search_items",
				title: "Search Zotero library",
				description:
					"Ranked search over the local Zotero library: titles, abstracts, creators, tags, publication, other fields, "
					+ "notes, PDF annotations, and Zotero's full-text index of attachments. Case/accent-insensitive; words are "
					+ "stemmed and prefix-matched (\"experimental\" also finds \"experiment\", \"experiments\").\n"
					+ "This is a LEXICAL search, so for a topical question YOU supply the vocabulary: break the request into 2-4 "
					+ "concepts and give each concept 4-10 synonyms/related terms via `concepts`, e.g. for 'experimental evidence on "
					+ "teaching with AI': concepts=[[\"experiment\",\"randomized\",\"RCT\",\"quasi-experimental\",\"field study\",\"causal\",\"effect\",\"meta-analysis\"], "
					+ "[\"AI\",\"generative AI\",\"ChatGPT\",\"LLM\",\"chatbot\",\"GenAI\"], [\"teaching\",\"learning\",\"students\",\"classroom\",\"course\",\"education\",\"instruction\",\"feedback\",\"tutor\"]]. "
					+ "Default mode 'best' returns items matching all concepts first, then items matching most of them (`coverage`).\n"
					+ "For high recall when a filter makes the set small (e.g. one year or one collection, see `total`), browse it "
					+ "without a query using includeAbstract=true and judge relevance yourself: each item comes with its abstract or, "
					+ "when it has none, an `excerpt` of its full text. Reading 50-150 such entries is cheap and finds items "
					+ "that never use your words.\n"
					+ "`query` string syntax (alternative to concepts): space-separated concepts; a|b|\"c d\" synonyms; \"exact phrase\"; -term excludes. "
					+ "Each result has `matched` (which fields each term hit). Next: get_items for full metadata/notes, get_attachments for file paths.",
				inputSchema: {
					type: "object",
					properties: {
						query: { type: "string", description: "Search query (see syntax above). Optional when filters are given." },
						concepts: {
							type: "array",
							items: { oneOf: [{ type: "array", items: { type: "string" } }, { type: "string" }] },
							description: "List of concepts, each a list of synonyms (or an 'a|b|c' string). Multi-word entries are phrases. Combined with `query` if both given."
						},
						mode: { type: "string", enum: ["best", "all", "any"], description: "best (default): all-concept matches first, then partial matches covering at least half the concepts. all: every concept required. any: at least one." },
						stem: { type: "boolean", description: "Stem single words (default true). Set false for exact word-prefix matching." },
						fields: {
							type: "array", items: { type: "string", enum: ALL_FIELD_GROUPS },
							description: "Restrict which fields are searched. Default: all. e.g. [\"title\",\"abstract\",\"tags\"] for a metadata-only search."
						},
						fulltext: { type: "boolean", description: "Include attachment full text (default true). Set false for tighter, metadata-only topical matches." },
						collection: { type: "string", description: "Collection key (or exact name/path) to restrict to." },
						includeSubcollections: { type: "boolean", description: "Default true." },
						tags: { type: "array", items: { type: "string" }, description: "Items must have ALL of these tags (exact, case-insensitive)." },
						itemTypes: { type: "array", items: { type: "string" }, description: "e.g. [\"journalArticle\",\"book\",\"bookSection\",\"conferencePaper\",\"thesis\",\"report\",\"webpage\",\"note\"]" },
						excludeItemTypes: { type: "array", items: { type: "string" }, description: "e.g. [\"note\",\"attachment\"] to drop standalone notes/files." },
						yearFrom: { type: "integer" },
						yearTo: { type: "integer" },
						addedAfter: { type: "string", description: "Only items added to Zotero on/after this date (YYYY-MM-DD)." },
						libraryID: { type: "integer", description: "Restrict to one library (1 = My Library). Default: all libraries." },
						includeTrashed: { type: "boolean", description: "Default false." },
						sort: { type: "string", enum: ["relevance", "dateAdded", "dateModified", "year", "yearAsc", "title"], description: "Default: relevance (query) / dateAdded (browse)." },
						limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 25." },
						offset: { type: "integer", minimum: 0 },
						includeAbstract: { type: "boolean", description: "Include abstracts in results (default false)." },
						abstractChars: { type: "integer", description: "Max abstract length when includeAbstract (default 1500)." },
						includeTags: { type: "boolean", description: "Include each item's tags (default false)." }
					},
					additionalProperties: false
				},
				annotations: RO,
				handler: searchItems
			},
			{
				name: "get_items",
				title: "Get item details",
				description: "Full metadata for one or more items by key: all fields, creators, tags, collections, related items, "
					+ "child notes (as plain text), and attachments with absolute file paths. Batch up to 50 keys.",
				inputSchema: {
					type: "object",
					properties: {
						keys: keysSchema,
						noteChars: { type: "integer", description: "Max characters per note text (default 2000; 0 = omit note text)." },
						libraryID: { type: "integer", description: "Only needed if a key exists in several libraries." }
					},
					required: ["keys"],
					additionalProperties: false
				},
				annotations: RO,
				handler: getItems
			},
			{
				name: "get_attachments",
				title: "Get attachment files",
				description: "Attachment files for items (or attachment keys): absolute `path` on disk, whether it `exists`, size, "
					+ "content type, and `fulltextCachePath` — a plain-text file holding Zotero's already-extracted text of the "
					+ "PDF/EPUB/HTML, which is usually the cheapest way to read a document. Batch up to 50 keys.",
				inputSchema: {
					type: "object",
					properties: { keys: keysSchema, libraryID: { type: "integer" } },
					required: ["keys"],
					additionalProperties: false
				},
				annotations: RO,
				handler: getAttachments
			},
			{
				name: "get_annotations",
				title: "Get PDF/EPUB annotations",
				description: "Highlights, underlines, notes and image annotations made in Zotero's reader, for a parent item or "
					+ "an attachment key, in reading order, with page labels, comments, colors and tags.",
				inputSchema: {
					type: "object",
					properties: {
						keys: keysSchema,
						query: { type: "string", description: "Only annotations whose text or comment contains this." },
						types: { type: "array", items: { type: "string", enum: Object.values(ANNOTATION_TYPES) } },
						limit: { type: "integer", description: "Default 300." },
						offset: { type: "integer" },
						libraryID: { type: "integer" }
					},
					required: ["keys"],
					additionalProperties: false
				},
				annotations: RO,
				handler: getAnnotations
			},
			{
				name: "list_collections",
				title: "List collections",
				description: "All collections as a flat list with full paths, keys, parent keys and item counts.",
				inputSchema: {
					type: "object",
					properties: {
						query: { type: "string", description: "Filter by substring of the collection path." },
						libraryID: { type: "integer" },
						limit: { type: "integer", description: "Default 500." }
					},
					additionalProperties: false
				},
				annotations: RO,
				handler: listCollections
			},
			{
				name: "list_tags",
				title: "List tags",
				description: "Tags with item counts, most used first. Useful to discover the library's vocabulary for a topic before searching.",
				inputSchema: {
					type: "object",
					properties: {
						query: { type: "string", description: "Substring filter." },
						includeAutomatic: { type: "boolean", description: "Include automatic (imported) tags. Default true." },
						libraryID: { type: "integer" },
						limit: { type: "integer", description: "Default 100." }
					},
					additionalProperties: false
				},
				annotations: RO,
				handler: listTags
			},
			{
				name: "library_info",
				title: "Library info",
				description: "Libraries (IDs, names, item counts), Zotero data/storage directories and version info.",
				inputSchema: { type: "object", properties: {}, additionalProperties: false },
				annotations: RO,
				handler: libraryInfo
			},

			// ------------------------------------------------------------------ writes
			{
				name: "add_note",
				title: "Add a note to an item",
				description: "Adds a child note to one regular item in My Library. Write `text` in Markdown (headings, lists, "
					+ "**bold**, *italic*, `code`, [links](https://...)) or plain text; raw HTML is not accepted. Only works when the "
					+ "user has allowed changes in Zotero.",
				inputSchema: {
					type: "object",
					properties: {
						key: { type: "string", description: "Key of the parent item." },
						text: { type: "string", description: `Note content (up to ${MAX_NOTE_CHARS} characters).` },
						format: { type: "string", enum: ["markdown", "text"], description: "Default markdown." }
					},
					required: ["key", "text"],
					additionalProperties: false
				},
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
				handler: addNote
			},
			{
				name: "organize_items",
				title: "Tag items or add them to collections",
				description: "Adds tags to items and/or adds items to existing collections, in My Library. Only adds: it never removes "
					+ "tags or takes items out of collections, and it can't create collections. Up to 50 items per call. If a tag "
					+ "differs only in case from one the library already uses, the existing spelling is used. Check list_tags first to "
					+ "reuse the library's vocabulary. Only works when the user has allowed changes in Zotero.",
				inputSchema: {
					type: "object",
					properties: {
						keys: keysSchema,
						addTags: { type: "array", items: { type: "string" }, maxItems: 20 },
						addToCollections: { type: "array", items: { type: "string" }, maxItems: 10, description: "Collection keys (or exact names/paths) from list_collections." }
					},
					required: ["keys"],
					additionalProperties: false
				},
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
				handler: organizeItems
			},
			{
				name: "add_item",
				title: "Add an item to Zotero",
				description: "Adds items to My Library. Prefer an `identifier` (DOI, ISBN, arXiv ID, PMID, SSRN ID, or a link containing "
					+ "one): Zotero looks it up with its own translators, the same as its 'Add Item by Identifier' button, so the "
					+ "metadata is accurate. ALWAYS also pass the `title` you expect, so a wrong identifier is caught: if the "
					+ "identifier resolves to a different work, nothing is added (status titleMismatch). If no lookup service knows "
					+ "the identifier, or there is none, the item is built from `metadata` you supply (Zotero field names, e.g. "
					+ "{itemType:'journalArticle', title, creators:[{firstName,lastName}], date, publicationTitle, volume, issue, pages, "
					+ "DOI, url}) and tagged \"" + LLM_DATA_TAG + "\". For an article with no DOI (common for older articles), "
					+ "give `metadata` only; its Extra field will say \"" + NO_DOI_NOTE + "\". The title check is fuzzy: typos and a "
					+ "missing subtitle are fine.Search the library first: items already there are not added "
					+ "again (status alreadyInLibrary) unless allowDuplicate. Zotero then tries to attach a PDF. "
					+ "To attach a PDF or EPUB yourself (when there is no automatic download), pass `attachments`: `{path}` for a file already "
					+ "on this computer (absolute path) or `{url}` for a direct public link; the file must really be a PDF/EPUB. Up to 10 items per "
					+ "call via `items`. Only works when the user has allowed changes in Zotero.",
				inputSchema: {
					type: "object",
					properties: {
						identifier: { type: "string", description: "DOI, ISBN, arXiv ID, PMID (\"PMID: 123\"), SSRN ID (\"SSRN 123456\"), or a doi.org/arxiv.org/ssrn.com/pubmed link." },
						title: { type: "string", description: "The title you expect; used to check the identifier." },
						metadata: { type: "object", description: "Fallback item data in Zotero field names, used only when the identifier lookup finds nothing (or there is no identifier)." },
						note: { type: "string", description: "Optional child note, in Markdown." },
							attachments: ATTACHMENTS_SCHEMA,
						items: {
							type: "array", maxItems: 10,
							items: {
								type: "object",
								properties: {
									identifier: { type: "string" },
									title: { type: "string" },
									metadata: { type: "object" },
									note: { type: "string" },
										attachments: ATTACHMENTS_SCHEMA
								},
								additionalProperties: false
							},
							description: "Several items at once (instead of the single-item fields)."
						},
						collections: { type: "array", items: { type: "string" }, maxItems: 10, description: "Existing collection keys or names to add the new items to." },
						tags: { type: "array", items: { type: "string" }, maxItems: 20 },
						findPDF: { type: "boolean", description: "Try to attach an open-access PDF (default true)." },
						allowDuplicate: { type: "boolean", description: "Add even if an item with the same identifier exists (default false)." }
					},
					additionalProperties: false
				},
				annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
				handler: addItem
			},
			{
				name: "update_fields",
				title: "Edit an item's fields",
				description: "Edits fields of one regular item in My Library, e.g. {fields: {date: '2021', pages: '12-30'}}. Field "
					+ "names are Zotero's; general names like publicationTitle are mapped to the item type's own field. A field that "
					+ "already has a value is only replaced with overwrite: true; nothing is changed if any field conflicts. `creators` "
					+ "replaces the whole creator list (also needs overwrite if there are creators). Returns old and new values. Use "
					+ "get_items first to see current values. Only works when the user has allowed changes in Zotero.",
				inputSchema: {
					type: "object",
					properties: {
						key: { type: "string" },
						fields: { type: "object", description: "Field name -> new value. An empty string clears the field (needs overwrite)." },
						creators: {
							type: "array",
							items: {
								type: "object",
								properties: {
									firstName: { type: "string" },
									lastName: { type: "string" },
									name: { type: "string", description: "Single-field name, e.g. an organisation." },
									creatorType: { type: "string", description: "Default: the type's main role, usually author." }
								},
								additionalProperties: false
							}
						},
						overwrite: { type: "boolean", description: "Allow replacing values that are already set (default false)." }
					},
					required: ["key"],
					additionalProperties: false
				},
				annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
				handler: updateFields
			}
		];

		return {
			definitions,
			async call(name, args) {
				const def = definitions.find(d => d.name === name);
				if (!def) throw new ToolError(`Unknown tool: ${name}`);
				if (args != null && (typeof args !== "object" || Array.isArray(args))) throw new ToolError("Arguments must be an object");
				return def.handler(args || {});
			},
			// exposed for tests
			_internal: { parseQuery, htmlToText, parseMultipartDate, assertReadOnly, markdownToHtml, textToHtml, parseIdentifier,
				titlesMatch, titleSimilarity, isbnsIn, LLM_DATA_TAG, NO_DOI_NOTE }
		};
	}

	return { create, ToolError };
})();

if (typeof module !== "undefined") module.exports = ZMCPTools;
