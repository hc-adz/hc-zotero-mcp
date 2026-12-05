// Tests for the write tools (add_note, organize_items, add_item, update_fields), with no Zotero needed.
//
// Builds a small Zotero-shaped database (a subset of the real schema, with made-up items), reads it
// through the normal Node env, and swaps Zotero's write layer for a fake that records every change
// instead of making it. Checks validation, duplicate detection, the identifier-first add flow, the
// "Created from LLM data" fallback, overwrite protection, the off switch, and that only SELECTs run.
//
// Usage: node test/write-tools.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { createEnv } = require("./node-env.cjs");
globalThis.ZMCPTools = require("../plugin/content/tools.js");
const ZMCPProtocol = require("../plugin/content/mcp.js");

// ------------------------------------------------------------------ fixture database
function buildDb(file) {
	const db = new DatabaseSync(file);
	db.exec(`
		CREATE TABLE itemTypesCombined (itemTypeID INT PRIMARY KEY, typeName TEXT, display INT, custom INT);
		CREATE TABLE fieldsCombined (fieldID INT PRIMARY KEY, fieldName TEXT, label TEXT, fieldFormatID INT, custom INT);
		CREATE TABLE itemTypeFieldsCombined (itemTypeID INT, fieldID INT, hide INT, orderIndex INT);
		CREATE TABLE baseFieldMappingsCombined (itemTypeID INT, baseFieldID INT, fieldID INT);
		CREATE TABLE creatorTypes (creatorTypeID INTEGER PRIMARY KEY, creatorType TEXT);
		CREATE TABLE itemTypeCreatorTypes (itemTypeID INT, creatorTypeID INT, primaryField INT);
		CREATE TABLE libraries (libraryID INTEGER PRIMARY KEY, type TEXT, editable INT);
		CREATE TABLE groups (groupID INT, libraryID INT, name TEXT);
		CREATE TABLE feeds (libraryID INT, name TEXT);
		CREATE TABLE items (itemID INTEGER PRIMARY KEY, itemTypeID INT, dateAdded TEXT, dateModified TEXT, libraryID INT, key TEXT);
		CREATE TABLE deletedItems (itemID INT, dateDeleted TEXT);
		CREATE TABLE itemDataValues (valueID INTEGER PRIMARY KEY, value);
		CREATE TABLE itemData (itemID INT, fieldID INT, valueID INT);
		CREATE TABLE creators (creatorID INTEGER PRIMARY KEY, firstName TEXT, lastName TEXT, fieldMode INT);
		CREATE TABLE itemCreators (itemID INT, creatorID INT, creatorTypeID INT, orderIndex INT);
		CREATE TABLE tags (tagID INTEGER PRIMARY KEY, name TEXT);
		CREATE TABLE itemTags (itemID INT, tagID INT, type INT);
		CREATE TABLE itemNotes (itemID INT, parentItemID INT, note TEXT, title TEXT);
		CREATE TABLE itemAttachments (itemID INT, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);
		CREATE TABLE collections (collectionID INTEGER PRIMARY KEY, collectionName TEXT, parentCollectionID INT, libraryID INT, key TEXT);
		CREATE TABLE deletedCollections (collectionID INT);
		CREATE TABLE collectionItems (collectionID INT, itemID INT, orderIndex INT);
	`);
	const ins = (sql, rows) => { const st = db.prepare(sql); for (const r of rows) st.run(...r); };
	const T = { annotation: 1, attachment: 3, book: 7, bookSection: 8, journalArticle: 22, note: 28 };
	ins("INSERT INTO itemTypesCombined VALUES (?,?,1,0)", Object.entries(T).map(([n, id]) => [id, n]));
	const F = { title: 1, abstractNote: 2, publicationTitle: 3, volume: 4, pages: 5, date: 6, DOI: 7, ISBN: 8, url: 9,
		extra: 10, bookTitle: 11, publisher: 12, issue: 13 };
	ins("INSERT INTO fieldsCombined VALUES (?,?,NULL,NULL,0)", Object.entries(F).map(([n, id]) => [id, n]));
	const typeFields = {
		journalArticle: ["title", "abstractNote", "publicationTitle", "volume", "issue", "pages", "date", "DOI", "url", "extra"],
		book: ["title", "abstractNote", "publisher", "date", "ISBN", "url", "extra"],
		bookSection: ["title", "bookTitle", "pages", "date", "ISBN", "publisher", "url", "extra"],
		note: [], attachment: ["title", "url"], annotation: []
	};
	const tf = [];
	for (const [t, fields] of Object.entries(typeFields)) fields.forEach((f, i) => tf.push([T[t], F[f], i]));
	ins("INSERT INTO itemTypeFieldsCombined VALUES (?,?,0,?)", tf);
	ins("INSERT INTO baseFieldMappingsCombined VALUES (?,?,?)", [[T.bookSection, F.publicationTitle, F.bookTitle]]);
	ins("INSERT INTO creatorTypes VALUES (?,?)", [[1, "author"], [2, "editor"], [3, "contributor"]]);
	ins("INSERT INTO itemTypeCreatorTypes VALUES (?,?,?)", [
		[T.journalArticle, 1, 1], [T.journalArticle, 2, 0], [T.journalArticle, 3, 0],
		[T.book, 1, 1], [T.book, 2, 0], [T.bookSection, 1, 1], [T.bookSection, 2, 0]
	]);
	ins("INSERT INTO libraries VALUES (?,?,1)", [[1, "user"], [2, "group"]]);
	ins("INSERT INTO groups VALUES (?,?,?)", [[99, 2, "Lab group"]]);
	const items = [
		[1, T.journalArticle, 1, "AAAA2345"], [2, T.book, 1, "BBBB2345"], [3, T.note, 1, "CCCC2345"],
		[4, T.journalArticle, 1, "DDDD2345"], [5, T.journalArticle, 2, "EEEE2345"], [6, T.attachment, 1, "FFFF2345"],
		[7, T.journalArticle, 1, "GGGG2345"]
	];
	ins("INSERT INTO items VALUES (?,?,'2024-01-01 00:00:00','2024-01-01 00:00:00',?,?)", items);
	ins("INSERT INTO deletedItems VALUES (?, '2024-02-01')", [[4]]);
	let v = 0;
	const data = (itemID, field, value) => {
		db.prepare("INSERT INTO itemDataValues VALUES (?,?)").run(++v, value);
		db.prepare("INSERT INTO itemData VALUES (?,?,?)").run(itemID, F[field], v);
	};
	data(1, "title", "Deep learning for teaching");
	data(1, "DOI", "10.1234/ABC.567");
	data(1, "date", "2020-00-00 2020");
	data(2, "title", "Learning Theory");
	data(2, "ISBN", "978-0-306-40615-7 0306406152");
	data(5, "title", "Group paper");
	data(7, "title", "Untitled draft");
	data(7, "extra", "PMID: 999111");
	ins("INSERT INTO creators VALUES (?,?,?,0)", [[1, "Ann", "Smith"]]);
	ins("INSERT INTO itemCreators VALUES (?,?,1,0)", [[1, 1]]);
	ins("INSERT INTO tags VALUES (?,?)", [[1, "Machine learning"], [2, "pedagogy"]]);
	ins("INSERT INTO itemTags VALUES (?,?,0)", [[1, 1], [2, 2]]);
	ins("INSERT INTO itemNotes VALUES (3,1,'<p>hi</p>','hi')", [[]]);
	ins("INSERT INTO itemAttachments VALUES (6,1,0,'application/pdf','storage:a.pdf')", [[]]);
	ins("INSERT INTO collections VALUES (?,?,?,1,?)", [
		[1, "Reading list", null, "COLL2345"], [2, "Teaching", null, "COLM2345"], [3, "Teaching", 1, "COLN2345"]
	]);
	db.close();
}

// ------------------------------------------------------------------ fake write layer
function fakeWrites(env) {
	const calls = [];
	const state = { enabled: true, lookups: {}, doi: {}, downloads: {} };
	Object.assign(env, {
		calls,
		state,
		writesEnabled: () => state.enabled,
		userLibraryID: 1,
		async createNote(a) { calls.push(["createNote", a]); return { key: "NOTE2345" }; },
		async organizeItems(a) {
			calls.push(["organizeItems", a]);
			return a.ops.map(o => ({ key: o.key, tagsAdded: o.tags, collectionsAdded: o.collectionKeys }));
		},
		async createItem(a) { calls.push(["createItem", a]); return { key: "NEWI2345" }; },
		async updateItem(a) {
			calls.push(["updateItem", a]);
			const changed = Object.fromEntries(Object.entries(a.fields).map(([k, v]) => [k, { before: "?", after: v }]));
			return a.creators ? { changed, creators: { before: [{}], after: a.creators } } : { changed };
		},
		async lookupIdentifier(query) {
			calls.push(["lookupIdentifier", query]);
			const k = JSON.stringify(query);
			return state.lookups[k] || { status: "notFound" };
		},
		async saveTranslated(a) { calls.push(["saveTranslated", a]); return ["TRAN2345"]; },
		async doiStatus(doi) { calls.push(["doiStatus", doi]); return state.doi[doi] || "registered"; },
		async findFile(a) { calls.push(["findFile", a]); return { status: "notFound" }; },
		async fileHead(p, n) {
				if (!fs.existsSync(p)) return { exists: false, isFile: false, size: 0, bytes: null };
				const st = fs.statSync(p);
				if (!st.isFile()) return { exists: true, isFile: false, size: 0, bytes: null };
				const fd = fs.openSync(p, "r");
				const buf = Buffer.alloc(Math.min(n, st.size));
				fs.readSync(fd, buf, 0, buf.length, 0);
				fs.closeSync(fd);
				return { exists: true, isFile: true, size: st.size, bytes: new Uint8Array(buf) };
			},
			async downloadToTemp(url, o) {
				calls.push(["downloadToTemp", url, o]);
				const d = state.downloads[url];
				if (!d) throw new Error("Couldn't download the link: 404");
				const tmp = path.join(os.tmpdir(), "hc-mcp-test-" + Math.random().toString(36).slice(2) + ".download");
				fs.writeFileSync(tmp, d);
				return { path: tmp, size: d.length };
			},
			async removeFile(p) { calls.push(["removeFile", p]); fs.rmSync(p, { force: true }); },
			async attachFile(a) { calls.push(["attachFile", a]); return { key: "ATT" + (calls.length + "").padStart(5, "2"), contentType: a.contentType }; },
			async appendChangeLog(e) { calls.push(["log", e]); }
	});
	return env;
}

(async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hc-zotero-mcp-write-"));
	const dbPath = path.join(dir, "zotero.sqlite");
	buildDb(dbPath);
	const env = fakeWrites(createEnv({ dbPath, fulltextPath: null, dataDir: dir }));
	const tools = ZMCPTools.create(env);
	const proto = ZMCPProtocol.create({ tools, serverInfo: { name: "t", version: "0" } });
	let id = 0;
	const call = async (name, args, { expectError = false } = {}) => {
		const res = JSON.parse((await proto.handleBody(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }))).body);
		const text = res.result.content[0].text;
		assert.equal(!!res.result.isError, expectError, `${name} ${JSON.stringify(args)} -> ${text}`);
		return JSON.parse(text);
	};
	const writes = () => env.calls.filter(c => !["lookupIdentifier", "doiStatus", "log"].includes(c[0]));
	const reset = () => { env.calls.length = 0; env.state.lookups = {}; env.state.doi = {}; };
	let passed = 0;
	const test = async (name, fn) => {
		reset();
		await fn();
		passed++;
		console.log("ok -", name);
	};
	const I = tools._internal;

	// ---------------------------------------------------------------- pure helpers
	await test("tool list has the four write tools with honest hints", async () => {
		const list = JSON.parse((await proto.handleBody(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).body).result.tools;
		const byName = Object.fromEntries(list.map(t => [t.name, t]));
		for (const n of ["add_note", "organize_items", "add_item", "update_fields"]) {
			assert.ok(byName[n], n);
			assert.equal(byName[n].annotations.readOnlyHint, false, n);
		}
		assert.equal(byName.update_fields.annotations.destructiveHint, true);
		assert.equal(byName.add_item.annotations.openWorldHint, true);
		assert.equal(byName.search_items.annotations.readOnlyHint, true);
	});

	await test("markdown becomes safe note HTML", async () => {
		const html = I.markdownToHtml("# Title\n\nSome **bold** and *it* and `x<y`.\n\n- one\n- two\n\n1. a\n2. b\n\n> quote\n\n"
			+ "[site](https://ex.com/a_b_c?x=1&y=2) [bad](javascript:alert(1)) <script>alert(1)</script> <img src=x onerror=alert(1)>");
		assert.match(html, /<h1>Title<\/h1>/);
		assert.match(html, /<strong>bold<\/strong>/);
		assert.match(html, /<em>it<\/em>/);
		assert.match(html, /<code>x&lt;y<\/code>/);
		assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
		assert.match(html, /<ol><li>a<\/li><li>b<\/li><\/ol>/);
		assert.match(html, /<blockquote>/);
		assert.match(html, /<a href="https:\/\/ex.com\/a_b_c\?x=1&amp;y=2">site<\/a>/);
		assert.doesNotMatch(html, /<script|<img|href="javascript/);
		assert.match(html, /&lt;script&gt;/);
		assert.equal(I.textToHtml("a <b>\nc\n\nd"), "<p>a &lt;b&gt;<br>c</p>\n<p>d</p>");
	});

	await test("identifiers are recognised (and bad ones rejected)", async () => {
		const p = (s) => { const r = I.parseIdentifier(s); return r && [r.type, r.value, r.query]; };
		assert.deepEqual(p("https://doi.org/10.1000/xyz123."), ["DOI", "10.1000/xyz123", { DOI: "10.1000/xyz123" }]);
		assert.deepEqual(p("doi:10.1016/j.cell.2009.01.002"), ["DOI", "10.1016/j.cell.2009.01.002", { DOI: "10.1016/j.cell.2009.01.002" }]);
		assert.deepEqual(p("(see 10.1000/abc(1)23)"), ["DOI", "10.1000/abc(1)23", { DOI: "10.1000/abc(1)23" }]);
		assert.deepEqual(p("SSRN 1234567"), ["SSRN", "1234567", { DOI: "10.2139/ssrn.1234567" }]);
		assert.deepEqual(p("https://papers.ssrn.com/sol3/papers.cfm?abstract_id=3456789"), ["SSRN", "3456789", { DOI: "10.2139/ssrn.3456789" }]);
		assert.deepEqual(p("https://ssrn.com/abstract=3456789"), ["SSRN", "3456789", { DOI: "10.2139/ssrn.3456789" }]);
		assert.deepEqual(p("arXiv:2301.01234v2"), ["arXiv", "2301.01234", { arXiv: "2301.01234" }]);
		assert.deepEqual(p("https://arxiv.org/abs/hep-th/9901001"), ["arXiv", "hep-th/9901001", { arXiv: "hep-th/9901001" }]);
		assert.deepEqual(p("2301.01234"), ["arXiv", "2301.01234", { arXiv: "2301.01234" }]);
		assert.deepEqual(p("PMID: 12345678"), ["PMID", "12345678", { PMID: "12345678" }]);
		assert.deepEqual(p("https://pubmed.ncbi.nlm.nih.gov/12345678/"), ["PMID", "12345678", { PMID: "12345678" }]);
		assert.deepEqual(p("ISBN 978-0-306-40615-7"), ["ISBN", "9780306406157", { ISBN: "9780306406157" }]);
		assert.deepEqual(p("0-306-40615-2"), ["ISBN", "9780306406157", { ISBN: "0306406152" }]);
		assert.equal(p("978-0-306-40615-8"), null, "bad ISBN checksum");
		assert.equal(p("12345678"), null, "bare number is not an identifier");
		assert.equal(p("hello world"), null);
		assert.deepEqual(I.isbnsIn("978-0-306-40615-7 0306406152 (pbk.)"), ["9780306406157", "9780306406157"]);
	});

	await test("title matching is fuzzy about scraped-title noise but not about a different work", async () => {
		const n = env.normalize;
		const yes = [
			["Teaching with AI", "Teaching with AI: A randomized field experiment"], // missing subtitle
			["Gašević on learning analytics", "Gasevic on Learning Analytics"], // accents, case
			["Teching wiht AI: a randomised feild experiment", "Teaching with AI: A randomized field experiment"], // typos, spelling
			["Behaviour change in organisations", "Behavior Change in Organizations"], // British/American
			["Deep learning in schools | ScienceDirect", "Deep learning in schools"], // site name appended
			["Teaching & learning online", "Teaching and Learning Online"], // & vs and
			["<i>Homo sapiens</i> in the Pleistocene", "Homo sapiens in the Pleistocene"], // markup
			["Cognitive load theory: recent advances", "Cognitive-load theory — recent advances in instructional design"] // punctuation, longer
		];
		for (const [a, b] of yes) assert.ok(I.titlesMatch(a, b, n), `should match: ${a} / ${b}`);
		const no = [
			["Teaching with AI", "Teaching with VR"], // short key word differs
			["Teaching with AI", "Protein folding in yeast cells"],
			["The economics of climate change", "The politics of migration policy"],
			["Gene expression in mice", "Gene expression in maize"]
		];
		for (const [a, b] of no) assert.ok(!I.titlesMatch(a, b, n), `should not match: ${a} / ${b}`);
	});

	// ---------------------------------------------------------------- off switch
	await test("every write tool refuses while changes are turned off", async () => {
		env.state.enabled = false;
		for (const [name, args] of [["add_note", { key: "AAAA2345", text: "x" }], ["organize_items", { keys: ["AAAA2345"], addTags: ["x"] }],
			["add_item", { identifier: "10.1000/x" }], ["update_fields", { key: "AAAA2345", fields: { volume: "2" } }]]) {
			const r = await call(name, args, { expectError: true });
			assert.match(r.error, /turned off/, name);
		}
		assert.equal(env.calls.length, 0);
		env.state.enabled = true;
	});

	// ---------------------------------------------------------------- add_note
	await test("add_note writes escaped HTML to a regular item and logs it", async () => {
		const r = await call("add_note", { key: "aaaa2345", text: "Summary with <b>tag</b>" });
		assert.equal(r.noteKey, "NOTE2345");
		const [[, a]] = writes();
		assert.equal(a.parentKey, "AAAA2345");
		assert.equal(a.libraryID, 1);
		assert.match(a.html, /&lt;b&gt;tag&lt;\/b&gt;/);
		assert.ok(env.calls.some(c => c[0] === "log" && c[1].tool === "add_note"));
	});

	await test("add_note refuses notes, trashed items and other libraries", async () => {
		assert.match((await call("add_note", { key: "CCCC2345", text: "x" }, { expectError: true })).error, /is a note/);
		assert.match((await call("add_note", { key: "DDDD2345", text: "x" }, { expectError: true })).error, /trash/);
		assert.match((await call("add_note", { key: "EEEE2345", text: "x" }, { expectError: true })).error, /My Library/);
		assert.match((await call("add_note", { key: "AAAA2345", text: "x".repeat(100001) }, { expectError: true })).error, /too long/);
		assert.equal(writes().length, 0);
	});

	// ---------------------------------------------------------------- organize_items
	await test("organize_items reuses existing tag spelling, files top-level items, tags child items", async () => {
		const r = await call("organize_items", { keys: ["AAAA2345", "FFFF2345", "ZZZZ2345"], addTags: ["machine learning", "new topic", "new topic"], addToCollections: ["COLL2345"] });
		assert.deepEqual(r.newTags, ["new topic"]);
		assert.deepEqual(r.usedExistingSpelling, [{ given: "machine learning", used: "Machine learning" }]);
		const [[, a]] = writes();
		assert.deepEqual(a.ops.map(o => [o.key, o.tags, o.collectionKeys]), [
			["AAAA2345", ["Machine learning", "new topic"], ["COLL2345"]],
			["FFFF2345", ["Machine learning", "new topic"], []]
		]);
		assert.match(r.items.find(i => i.key === "ZZZZ2345").error, /not found/);
		assert.match(r.items.find(i => i.key === "FFFF2345").note, /can't be added to collections/);
	});

	await test("organize_items rejects ambiguous collection names and empty requests", async () => {
		assert.match((await call("organize_items", { keys: ["AAAA2345"], addToCollections: ["Teaching"] }, { expectError: true })).error, /ambiguous/);
		assert.match((await call("organize_items", { keys: ["AAAA2345"], addToCollections: ["Nope"] }, { expectError: true })).error, /not found/);
		assert.match((await call("organize_items", { keys: ["AAAA2345"] }, { expectError: true })).error, /addTags/);
		assert.match((await call("organize_items", { keys: ["AAAA2345"], addTags: ["x".repeat(256)] }, { expectError: true })).error, /too long/);
		assert.equal(writes().length, 0);
	});

	// ---------------------------------------------------------------- add_item
	const found = (title, extra = {}) => ({ status: "found", items: [{ itemType: "journalArticle", title, creators: [{ lastName: "Lee", firstName: "B" }], date: "2021", ...extra }] });

	await test("add_item: an item already in the library is not added again (DOI is case-insensitive)", async () => {
		const r = await call("add_item", { identifier: "https://doi.org/10.1234/abc.567", title: "Deep learning for teaching" });
		assert.equal(r.results[0].status, "alreadyInLibrary");
		assert.equal(r.results[0].item.key, "AAAA2345");
		assert.ok(!env.calls.some(c => c[0] === "lookupIdentifier"));
		assert.equal(writes().length, 0);
	});

	await test("add_item: ISBN-10 metadata matches the ISBN-13 already in the library", async () => {
		const r = await call("add_item", { metadata: { itemType: "book", title: "Learning Theory", ISBN: "0-306-40615-2" } });
		assert.equal(r.results[0].status, "alreadyInLibrary");
		assert.equal(r.results[0].item.key, "BBBB2345");
	});

	await test("add_item: PMID duplicates are found through Extra", async () => {
		const r = await call("add_item", { identifier: "PMID: 999111" });
		assert.equal(r.results[0].status, "alreadyInLibrary");
		assert.equal(r.results[0].item.key, "GGGG2345");
	});

	await test("add_item: a found identifier is saved through Zotero's translator path, then tagged and given a PDF try", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.5555/new.1" })] = found("Teaching with AI: A field experiment", { DOI: "10.5555/new.1" });
		const r = await call("add_item", { identifier: "10.5555/new.1", title: "Teaching with AI", collections: ["Reading list"], tags: ["pedagogy"], note: "Why it matters" });
		const res = r.results[0];
		assert.equal(res.status, "added");
		assert.equal(res.source, "lookup");
		assert.equal(res.key, "TRAN2345");
		const w = writes();
		assert.deepEqual(w.map(c => c[0]), ["saveTranslated", "organizeItems", "createNote", "findFile"]);
		assert.deepEqual(w[0][1].collectionKeys, ["COLL2345"]);
		assert.deepEqual(w[1][1].ops[0].tags, ["pedagogy"]);
		assert.equal(w[3][1].triedDuringImport, true);
		assert.ok(!w.some(c => c[0] === "createItem"), "the model's metadata is not used when the lookup works");
		const log = env.calls.find(c => c[0] === "log")[1];
		assert.equal(log.tool, "add_item");
		assert.equal(log.items[0].source, "lookup");
	});

	await test("add_item: SSRN IDs are looked up through their DOI", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.2139/ssrn.3456789" })] = found("Law and markets");
		const r = await call("add_item", { identifier: "SSRN 3456789", title: "Law and markets", findPDF: false });
		assert.equal(r.results[0].status, "added");
		assert.ok(!writes().some(c => c[0] === "findFile"));
	});

	await test("add_item: an identifier for a different work adds nothing", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.5555/wrong" })] = found("Protein folding in yeast");
		const r = await call("add_item", { identifier: "10.5555/wrong", title: "Teaching with AI", metadata: { title: "Teaching with AI" } });
		assert.equal(r.results[0].status, "titleMismatch");
		assert.equal(r.results[0].identifierResolvesTo.title, "Protein folding in yeast");
		assert.equal(r.added, 0);
		assert.equal(writes().length, 0);
	});

	await test("add_item: falls back to LLM data, tagged, with an unregistered DOI moved to Extra", async () => {
		env.state.doi["10.5555/ghost"] = "notRegistered";
		const r = await call("add_item", {
			identifier: "10.5555/ghost",
			metadata: { itemType: "journalArticle", title: "A paper the model knows", DOI: "10.5555/ghost", date: "2019", volume: 3,
				creators: [{ firstName: "Ann", lastName: "Smith" }, { name: "WHO" }] }
		});
		const res = r.results[0];
		assert.equal(res.status, "added");
		assert.equal(res.source, "llmData");
		assert.equal(res.tagged, "Created from LLM data");
		const [[, a]] = writes().filter(c => c[0] === "createItem");
		assert.deepEqual(a.tags, ["Created from LLM data"]);
		assert.equal(a.fields.DOI, undefined);
		assert.match(a.fields.extra, /not found at doi\.org: 10\.5555\/ghost/);
		assert.equal(a.fields.volume, "3");
		assert.deepEqual(a.creators, [{ firstName: "Ann", lastName: "Smith", creatorType: "author" }, { name: "WHO", creatorType: "author" }]);
		assert.equal(writes().find(c => c[0] === "findFile")[1].triedDuringImport, false);
	});

	await test("add_item: a registered DOI that translators can't read is kept in the fallback item", async () => {
		const r = await call("add_item", { identifier: "10.5555/real", metadata: { title: "Real but obscure" } });
		const [[, a]] = writes().filter(c => c[0] === "createItem");
		assert.equal(r.results[0].source, "llmData");
		assert.equal(a.fields.DOI, "10.5555/real");
		assert.equal(a.fields.extra, undefined);
	});

	await test("add_item: a slightly-off title from the model still accepts the looked-up item", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.5555/typo" })] = found("Behavior Change in Organizations: A Review");
		const r = await call("add_item", { identifier: "10.5555/typo", title: "Behaviour change in organisations", findPDF: false });
		assert.equal(r.results[0].status, "added");
		assert.equal(r.results[0].source, "lookup");
	});

	await test("add_item: a journal article with no DOI from the model says so in Extra", async () => {
		const r = await call("add_item", { metadata: { itemType: "journalArticle", title: "An old article", date: "1962", extra: "Original date: 1962" } });
		const [[, a]] = writes().filter(c => c[0] === "createItem");
		assert.equal(a.fields.extra, "Original date: 1962\nNo DOI provided by LLM");
		assert.deepEqual(r.results[0].extraNotes, ["No DOI provided by LLM"]);
		assert.deepEqual(a.tags, ["Created from LLM data"]);
	});

	await test("add_item: the no-DOI note is only for journal articles that truly had no DOI", async () => {
		await call("add_item", { metadata: { itemType: "book", title: "A book", publisher: "P" } });
		assert.equal(writes().filter(c => c[0] === "createItem")[0][1].fields.extra, undefined, "books don't get it");
		reset();
		await call("add_item", { metadata: { title: "With DOI in Extra", extra: "DOI: 10.5555/inextra" } });
		assert.doesNotMatch(writes().filter(c => c[0] === "createItem")[0][1].fields.extra, /No DOI/, "DOI given in Extra");
		reset();
		env.state.doi["10.5555/ghost2"] = "notRegistered";
		await call("add_item", { identifier: "10.5555/ghost2", metadata: { title: "Ghost" } });
		const extra = writes().filter(c => c[0] === "createItem")[0][1].fields.extra;
		assert.match(extra, /not found at doi\.org/);
		assert.doesNotMatch(extra, /No DOI provided/, "a DOI was given, just not a registered one");
	});

	await test("add_item: an SSRN paper the translators miss keeps its registered SSRN DOI", async () => {
		await call("add_item", { identifier: "https://ssrn.com/abstract=1112223", metadata: { title: "Working paper" } });
		const [[, a]] = writes().filter(c => c[0] === "createItem");
		assert.equal(a.fields.DOI, "10.2139/ssrn.1112223");
	});

	await test("add_item: network problems never fall back to LLM data", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.5555/x" })] = { status: "error", error: "NS_ERROR_OFFLINE" };
		let r = await call("add_item", { identifier: "10.5555/x", metadata: { title: "X" } });
		assert.equal(r.results[0].status, "lookupFailed");
		env.state.doi["10.1000/1"] = "unreachable";
		r = await call("add_item", { identifier: "ISBN 978-0-306-40615-7", metadata: { itemType: "book", title: "X" }, allowDuplicate: true });
		assert.equal(r.results[0].status, "lookupFailed");
		assert.equal(writes().length, 0);
	});

	await test("add_item: not found and no metadata adds nothing and says how to proceed", async () => {
		env.state.doi["10.5555/nothing"] = "notRegistered";
		const r = await call("add_item", { identifier: "10.5555/nothing" });
		assert.equal(r.results[0].status, "notFound");
		assert.equal(r.results[0].doiRegistered, false);
		assert.match(r.results[0].message, /Created from LLM data/);
		assert.equal(writes().length, 0);
	});

	await test("add_item: metadata is checked against Zotero's schema, with base fields mapped", async () => {
		await call("add_item", { metadata: { itemType: "bookSection", title: "A chapter", publicationTitle: "The book", creators: [{ lastName: "Ng", creatorType: "editor" }] } });
		const [[, a]] = writes().filter(c => c[0] === "createItem");
		assert.equal(a.fields.bookTitle, "The book");
		assert.equal(a.fields.publicationTitle, undefined);
		reset();
		let r = await call("add_item", { metadata: { title: "X", foo: "bar", ISBN: "1" } });
		assert.match(r.results[0].error, /Not valid for a journalArticle: foo, ISBN/);
		r = await call("add_item", { metadata: { itemType: "note", title: "X" } });
		assert.match(r.results[0].error, /Unknown item type/);
		r = await call("add_item", { metadata: { volume: "2" } });
		assert.match(r.results[0].error, /needs a title/);
		r = await call("add_item", { metadata: { title: "X", creators: [{ lastName: "A", creatorType: "director" }] } });
		assert.match(r.results[0].error, /not a valid creator type/);
		r = await call("add_item", { identifier: "not an id", metadata: { title: "X" } });
		assert.match(r.results[0].error, /Not a recognisable/);
		assert.equal(writes().length, 0);
	});

	await test("add_item: batches are capped and can't mix forms", async () => {
		await call("add_item", { items: Array.from({ length: 11 }, () => ({ identifier: "10.1/x" })) }, { expectError: true });
		await call("add_item", { items: [{ identifier: "10.1/x" }], identifier: "10.1/y" }, { expectError: true });
		await call("add_item", {}, { expectError: true });
	});

	// ---------------------------------------------------------------- update_fields
	await test("update_fields protects existing values unless overwrite is set", async () => {
		let r = await call("update_fields", { key: "AAAA2345", fields: { title: "New title", volume: "4" } }, { expectError: true });
		assert.match(r.error, /title \(now: "Deep learning for teaching"\).*Nothing was changed/);
		assert.equal(writes().length, 0);
		r = await call("update_fields", { key: "AAAA2345", fields: { volume: "4", date: "2020" } });
		assert.deepEqual(writes()[0][1].fields, { volume: "4" });
		assert.deepEqual(r.unchanged, ["date"]);
		reset();
		r = await call("update_fields", { key: "AAAA2345", fields: { title: "New title" }, overwrite: true });
		assert.equal(r.changed.title.after, "New title");
		assert.equal(env.calls.find(c => c[0] === "log")[1].tool, "update_fields");
	});

	await test("update_fields validates fields and creators", async () => {
		assert.match((await call("update_fields", { key: "AAAA2345", fields: { ISBN: "x" } }, { expectError: true })).error, /Not valid for a journalArticle: ISBN/);
		assert.match((await call("update_fields", { key: "AAAA2345", creators: [{ lastName: "Lee" }] }, { expectError: true })).error, /creators \(now: 1\)/);
		await call("update_fields", { key: "AAAA2345", creators: [{ lastName: "Lee" }], overwrite: true });
		assert.match((await call("update_fields", { key: "CCCC2345", fields: { title: "x" } }, { expectError: true })).error, /is a note/);
		assert.match((await call("update_fields", { key: "EEEE2345", fields: { volume: "1" } }, { expectError: true })).error, /My Library/);
		assert.match((await call("update_fields", { key: "AAAA2345" }, { expectError: true })).error, /fields/);
		assert.equal(writes().length, 1);
	});

	// ---------------------------------------------------------------- attachments
	const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n%%EOF\n");
	const goodPdf = path.join(dir, "paper.pdf");
	const fakePdf = path.join(dir, "fake.pdf");
	const epub = path.join(dir, "book.epub");
	fs.writeFileSync(goodPdf, PDF);
	fs.writeFileSync(fakePdf, "<html><body>Please log in</body></html>");
	fs.writeFileSync(epub, Buffer.concat([Buffer.from([0x50, 0x4B, 3, 4]), Buffer.from("mimetypeapplication/epub+zip")]));
	const meta1 = { itemType: "journalArticle", title: "A paper with no easy download", creators: [{ firstName: "A", lastName: "Writer" }], date: "2022" };

	await test("add_item: a local PDF is attached, the automatic PDF search is skipped, and it is logged", async () => {
		const r = await call("add_item", { metadata: meta1, attachments: [{ path: goodPdf }] });
		const res = r.results[0];
		assert.equal(res.status, "added");
		assert.equal(res.attachments[0].status, "attached");
		assert.equal(res.attachments[0].source, "path");
		const w = writes();
		assert.deepEqual(w.map(c => c[0]), ["createItem", "attachFile"]);
		assert.equal(w[1][1].path, goodPdf);
		assert.equal(w[1][1].parentKey, "NEWI2345");
		assert.equal(w[1][1].contentType, "application/pdf");
		assert.equal(w[1][1].title, "Full Text PDF");
		assert.ok(!w[1][1].owned, "the user's own file is never treated as a temp file");
		const log = env.calls.find(c => c[0] === "log")[1];
		assert.equal(log.items[0].attachments[0].path, goodPdf);
	});

	await test("add_item: an EPUB is accepted, and works together with a looked-up item and custom title", async () => {
		env.state.lookups[JSON.stringify({ DOI: "10.5555/att.1" })] = found("Teaching with AI", { DOI: "10.5555/att.1" });
		const r = await call("add_item", { identifier: "10.5555/att.1", title: "Teaching with AI",
			attachments: [{ path: epub, title: "My copy" }, { path: goodPdf }] });
		const w = writes();
		assert.deepEqual(w.map(c => c[0]), ["saveTranslated", "attachFile", "attachFile"]);
		assert.equal(w[1][1].contentType, "application/epub+zip");
		assert.equal(w[1][1].title, "My copy");
		assert.equal(r.results[0].attachments.length, 2);
	});

	await test("add_item: a file that isn't really a PDF adds nothing at all", async () => {
		const r = await call("add_item", { metadata: meta1, attachments: [{ path: fakePdf }] });
		assert.equal(r.added, 0);
		assert.match(r.results[0].error, /Only PDF and EPUB/);
		assert.equal(writes().length, 0);
	});

	await test("add_item: missing files, folders, empty files and non-absolute paths add nothing", async () => {
		const empty = path.join(dir, "empty.pdf");
		fs.writeFileSync(empty, "");
		for (const [p, re] of [[path.join(dir, "nope.pdf"), /File not found/], [dir, /Not a file/], [empty, /empty/],
			["paper.pdf", /absolute path/], ["\\\\server\\share\\a.pdf", /absolute path/], ["file:///etc/passwd", /absolute path/], ["//server/share/a.pdf", /absolute path/]]) {
			const r = await call("add_item", { metadata: meta1, attachments: [{ path: p }] });
			assert.match(r.results[0].error, re, p);
		}
		assert.equal(writes().length, 0);
	});

	await test("add_item: each attachment needs exactly one of path/url, and at most three per item", async () => {
		assert.match((await call("add_item", { metadata: meta1, attachments: [{}] })).results[0].error, /exactly one/);
		assert.match((await call("add_item", { metadata: meta1, attachments: [{ path: goodPdf, url: "https://example.org/a.pdf" }] })).results[0].error, /exactly one/);
		assert.match((await call("add_item", { metadata: meta1, attachments: [{ path: goodPdf }, { path: goodPdf }, { path: goodPdf }, { path: goodPdf }] })).results[0].error, /At most 3/);
		assert.equal(writes().length, 0);
	});

	await test("add_item: links to this computer or a private network are refused", async () => {
		for (const u of ["http://localhost:37119/x.pdf", "http://127.0.0.1/a.pdf", "http://[::1]/a.pdf", "http://192.168.1.5/a.pdf", "http://10.0.0.2/a.pdf",
			"http://169.254.169.254/latest", "http://2130706433/a.pdf", "http://intranet/a.pdf", "http://printer.local/a.pdf", "ftp://example.org/a.pdf",
			"file:///C:/secret.pdf", "https://user:pw@example.org/a.pdf", "not a url"]) {
			const r = await call("add_item", { metadata: meta1, attachments: [{ url: u }] });
			assert.equal(r.results[0].status, "error", u);
		}
		assert.equal(writes().length, 0);
		assert.ok(!env.calls.some(c => c[0] === "downloadToTemp"));
	});

	await test("add_item: a linked PDF is downloaded to a temp file, checked, attached as owned, and the temp file removed", async () => {
		env.state.downloads["https://example.org/files/paper.pdf"] = PDF;
		const r = await call("add_item", { metadata: meta1, attachments: [{ url: "https://example.org/files/paper.pdf" }] });
		assert.equal(r.results[0].attachments[0].status, "attached");
		const att = env.calls.find(c => c[0] === "attachFile")[1];
		assert.equal(att.owned, true);
		assert.equal(att.contentType, "application/pdf");
		const tmp = env.calls.find(c => c[0] === "downloadToTemp");
		assert.equal(tmp[2].maxBytes, 100 * 1024 * 1024);
		assert.ok(env.calls.some(c => c[0] === "removeFile"), "temp file is cleaned up");
	});

	await test("add_item: a link that returns a web page keeps the item but attaches nothing, and says why", async () => {
		env.state.downloads["https://example.org/login"] = Buffer.from("<html>Sign in</html>");
		const r = await call("add_item", { metadata: meta1, attachments: [{ url: "https://example.org/login" }], findPDF: false });
		assert.equal(r.results[0].status, "added");
		assert.equal(r.results[0].attachments[0].status, "error");
		assert.match(r.results[0].attachments[0].error, /didn't return a PDF/);
		assert.ok(!env.calls.some(c => c[0] === "attachFile"));
		assert.ok(env.calls.some(c => c[0] === "removeFile"));
	});

	await test("add_item: a failed download keeps the item, and the automatic PDF search still runs", async () => {
		const r = await call("add_item", { metadata: meta1, attachments: [{ url: "https://example.org/gone.pdf" }] });
		assert.equal(r.results[0].status, "added");
		assert.match(r.results[0].attachments[0].error, /Couldn't download/);
		assert.ok(writes().some(c => c[0] === "findFile"));
	});

	await test("add_item: attachments in a batch go to their own item; a duplicate attaches nothing", async () => {
		const r = await call("add_item", { items: [
			{ metadata: meta1, attachments: [{ path: goodPdf }] },
			{ identifier: "10.1234/abc.567", title: "Deep learning for teaching", attachments: [{ path: goodPdf }] }
		], findPDF: false });
		assert.equal(r.results[0].attachments[0].status, "attached");
		assert.equal(env.calls.filter(c => c[0] === "attachFile").length, 1);
		assert.ok(r.results[1].status !== "added");
		assert.match(r.results[1].attachments, /Not attached/);
	});

	// ---------------------------------------------------------------- SQL stays read-only
	const nonSelect = env.queries.filter(s => !/^\s*SELECT\b/i.test(s));
	assert.deepEqual(nonSelect, [], "only SELECT statements may be issued");
	env.db.close();
	fs.rmSync(dir, { recursive: true, force: true });
	console.log(`\nALL ${passed} WRITE-TOOL CHECKS PASSED (${env.queries.length} SELECT statements, none other)`);
})().catch((e) => {
	console.error("FAILED:", e);
	process.exit(1);
});
