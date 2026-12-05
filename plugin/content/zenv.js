/*
 * HC Zotero MCP — environment adapter that backs tools.js with Zotero's own APIs.
 *
 * All SQL runs through Zotero.DB (the single connection Zotero itself uses — zotero.sqlite is
 * opened with an exclusive lock, so no second connection is possible). Only SELECTs are issued
 * (enforced again in tools.js), never inside a transaction.
 *
 * Changes (only when the user has turned them on) never use SQL: they go through Zotero's object
 * API (Zotero.Item, Zotero.Translate), exactly as Zotero's own UI does.
 */
var ZMCPZoteroEnv = (function () {
	"use strict";

	const Cc = Components.classes;
	const Ci = Components.interfaces;

	function fallbackNormalize(s) {
		if (!s) return s || "";
		return s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
			.replace(/[‘’‚‛′]/g, "'")
			.replace(/[“”„‟″]/g, '"')
			.replace(/[‐-―−]/g, "-")
			.normalize("NFC");
	}

	function create({ pluginVersion, prefPrefix }) {
		const normalize = (Zotero.Utilities.Internal && Zotero.Utilities.Internal.normalizeForSearch)
			? (s => Zotero.Utilities.Internal.normalizeForSearch(s || "") || "")
			: fallbackNormalize;

		function localFile(path) {
			const f = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
			f.initWithPath(path);
			return f;
		}

		function joinPath(base, ...parts) {
			const f = localFile(base);
			for (const p of parts) {
				for (const seg of String(p).split(/[\\/]/)) {
					if (seg && seg !== "." && seg !== "..") f.append(seg);
				}
			}
			return f.path;
		}

		// ---------------------------------------------------------------- writes
		// Everything below changes the library, always through Zotero's object API (never SQL), so
		// Zotero's own validation, notifier, UI and sync all see the change. tools.js decides what
		// may be written; these functions only carry it out.

		const writesEnabled = () => Zotero.Prefs.get(prefPrefix + "allowWrites", true) === true;
		const changeLogDir = () => joinPath(Zotero.DataDirectory.dir, "hc-zotero-mcp");
		const changeLogPath = () => joinPath(changeLogDir(), "changes.jsonl");
		const FILE_TYPES = () => Zotero.Attachments.FIND_AVAILABLE_FILE_TYPES || ["application/pdf", "application/epub+zip"];

		async function getItem(libraryID, key) {
			const item = await Zotero.Items.getByLibraryAndKeyAsync(libraryID, key);
			if (!item) throw new Error(`Item ${key} not found`);
			await item.loadAllData();
			return item;
		}

		function collectionID(libraryID, key) {
			const c = Zotero.Collections.getByLibraryAndKey(libraryID, key);
			if (!c || c.deleted) throw new Error(`Collection ${key} not found`);
			return c.id;
		}

		function fileAttachment(item) {
			const types = FILE_TYPES();
			for (const a of Zotero.Items.get(item.getAttachments())) {
				if (a && !a.deleted && types.includes(a.attachmentContentType)) return a;
			}
			return null;
		}

		function withTimeout(promise, ms) {
			let timer;
			return Promise.race([
				promise.finally(() => clearTimeout(timer)),
				new Promise((resolve) => { timer = setTimeout(() => resolve(TIMED_OUT), ms); })
			]);
		}
		const TIMED_OUT = {};

		const writeApi = {
			writesEnabled,
			get userLibraryID() {
				return Zotero.Libraries.userLibraryID;
			},

			async createNote({ libraryID, parentKey, html }) {
				const parent = await getItem(libraryID, parentKey);
				const note = new Zotero.Item("note");
				note.libraryID = libraryID;
				note.parentID = parent.id;
				note.setNote(html);
				await note.saveTx();
				return { key: note.key };
			},

			// All items in one transaction: either every change is saved or none is
			async organizeItems({ libraryID, ops }) {
				let results;
				await Zotero.DB.executeTransaction(async () => {
					results = [];
					for (const op of ops) {
						const item = await getItem(libraryID, op.key);
						const tagsAdded = [];
						for (const tag of op.tags || []) {
							if (!item.hasTag(tag)) {
								item.addTag(tag, 0);
								tagsAdded.push(tag);
							}
						}
						const collectionsAdded = [];
						for (const key of op.collectionKeys || []) {
							const id = collectionID(libraryID, key);
							if (!item.inCollection(id)) {
								item.addToCollection(id);
								collectionsAdded.push(key);
							}
						}
						if (item.hasChanged()) await item.save();
						results.push({ key: op.key, tagsAdded, collectionsAdded });
					}
				});
				return results;
			},

			async createItem({ libraryID, itemType, fields, creators, tags, collectionKeys }) {
				const item = new Zotero.Item(itemType);
				item.libraryID = libraryID;
				for (const [field, value] of Object.entries(fields)) item.setField(field, value);
				if (creators && creators.length) item.setCreators(creators);
				for (const tag of tags || []) item.addTag(tag, 0);
				if (collectionKeys && collectionKeys.length) item.setCollections(collectionKeys.map(k => collectionID(libraryID, k)));
				await item.saveTx();
				return { key: item.key };
			},

			async updateItem({ libraryID, key, fields, creators }) {
				const item = await getItem(libraryID, key);
				const changed = {};
				for (const [field, value] of Object.entries(fields || {})) {
					const before = item.getField(field);
					item.setField(field, value);
					const after = item.getField(field);
					if (before !== after) changed[field] = { before, after };
				}
				let creatorChange = null;
				if (creators) {
					const before = item.getCreatorsJSON();
					item.setCreators(creators);
					creatorChange = { before, after: item.getCreatorsJSON() };
				}
				if (item.hasChanged()) await item.saveTx();
				return creatorChange ? { changed, creators: creatorChange } : { changed };
			},

			// Look an identifier up with Zotero's search translators without saving anything, so the
			// result can be checked first (the same translators as "Add Item by Identifier").
			async lookupIdentifier(query) {
				let translate;
				try {
					translate = new Zotero.Translate.Search();
					translate.setIdentifier(query);
					const translators = await translate.getTranslators();
					if (!translators || !translators.length) {
						return { status: "error", error: "No Zotero translator can look up this kind of identifier" };
					}
					translate.setTranslator(translators);
					const items = await translate.translate({ libraryID: false, saveAttachments: false });
					const list = (Array.isArray(items) && items.length ? items : translate.newItems) || [];
					return list.length ? { status: "found", items: list } : { status: "notFound" };
				}
				catch (e) {
					const msg = String(e && e.message || e);
					if (translate && (e === translate.ERROR_NO_RESULTS || msg === translate.ERROR_NO_RESULTS)) return { status: "notFound" };
					return { status: "error", error: msg.slice(0, 300) };
				}
			},

			// Save a looked-up item the way Zotero saves translation results. With attachments on,
			// Zotero also tries to download an open-access PDF (if its "Automatically attach
			// associated PDFs" setting is on).
			async saveTranslated({ libraryID, item, collectionKeys }) {
				const collections = (collectionKeys || []).map(k => collectionID(libraryID, k));
				for (const k of ["creators", "tags", "notes", "attachments", "seeAlso"]) {
					if (!Array.isArray(item[k])) item[k] = [];
				}
				const ItemSaver = Zotero.Translate.ItemSaver;
				const saver = new ItemSaver({
					libraryID,
					collections: collections.length ? collections : false,
					attachmentMode: ItemSaver.ATTACHMENT_MODE_DOWNLOAD
				});
				const saved = await saver.saveItems([item], () => {}, () => {});
				return saved.map(i => i.key);
			},

			// Does doi.org know this DOI? Distinguishes a wrong DOI from a network problem.
			async doiStatus(doi) {
				try {
					const url = "https://doi.org/api/handles/" + doi.split("/").map(encodeURIComponent).join("/");
					const xhr = await Zotero.HTTP.request("GET", url, { successCodes: [200, 404], timeout: 15000, responseType: "json" });
					if (xhr.status === 404) return "notRegistered";
					const code = xhr.response && xhr.response.responseCode;
					return code === 1 ? "registered" : "notRegistered";
				}
				catch (e) {
					return "unreachable";
				}
			},

			// Try to attach an open-access PDF/EPUB, the same as Zotero's "Find Full Text"
			async findFile({ libraryID, key, triedDuringImport }) {
				const item = await getItem(libraryID, key);
				const existing = fileAttachment(item);
				if (existing) return { status: "attached", attachmentKey: existing.key, contentType: existing.attachmentContentType };
				const A = Zotero.Attachments;
				if (!A.canFindFileForItem(item)) return { status: "notAttempted", reason: "The item has no DOI or URL to search with" };
				// Zotero already looked while saving the lookup result
				if (triedDuringImport && Zotero.Prefs.get("downloadAssociatedFiles")) return { status: "notFound" };
				const find = A.addAvailableFile || A.addAvailablePDF;
				const res = await withTimeout(find.call(A, item), 90000);
				if (res === TIMED_OUT) {
					return { status: "stillSearching", message: "Zotero is still looking; check get_attachments in a minute." };
				}
				return res ? { status: "attached", attachmentKey: res.key, contentType: res.attachmentContentType } : { status: "notFound" };
			},

			// First bytes of a local file, for checking what it really is before it is attached
			async fileHead(path, n) {
				let st;
				try { st = await IOUtils.stat(path); }
				catch (e) { return { exists: false, isFile: false, size: 0, bytes: null }; }
				const isFile = st.type === "regular";
				if (!isFile || !st.size) return { exists: true, isFile, size: st.size || 0, bytes: null };
				return { exists: true, isFile, size: st.size, bytes: await IOUtils.read(path, { maxBytes: n }) };
			},

			// Download a link into Zotero's temp folder (the caller deletes it), giving up past maxBytes
			async downloadToTemp(url, { maxBytes, timeout }) {
				const dest = joinPath(Zotero.getTempDirectory().path, "hc-mcp-" + Zotero.Utilities.randomString(10) + ".download");
				let tooBig = false;
				let xhr;
				try {
					xhr = await Zotero.HTTP.request("GET", url, {
						responseType: "arraybuffer",
						timeout,
						requestObserver: (req) => {
							req.addEventListener("progress", (e) => {
								if (e.loaded > maxBytes) { tooBig = true; req.abort(); }
							});
						}
					});
				}
				catch (e) {
					if (tooBig) throw new Error(`The file is larger than ${Math.round(maxBytes / 1048576)} MB`);
					throw new Error("Couldn't download the link: " + String(e && e.message || e).slice(0, 200));
				}
				const data = new Uint8Array(xhr.response);
				if (data.length > maxBytes) throw new Error(`The file is larger than ${Math.round(maxBytes / 1048576)} MB`);
				await IOUtils.write(dest, data);
				return { path: dest, size: data.length };
			},

			async removeFile(path) {
				await IOUtils.remove(path, { ignoreAbsent: true });
			},

			// Copy a file into Zotero's storage as a child attachment of an item (the original stays put).
			// `owned` marks a temp file we downloaded: it gets its proper extension and is deleted afterwards.
			async attachFile({ libraryID, parentKey, path, title, contentType, owned }) {
				const parent = await getItem(libraryID, parentKey);
				let file = path;
				const options = { libraryID, parentItemID: parent.id, title, contentType };
				try {
					if (owned) {
						file = path.replace(/\.[^.\\/]*$/, "") + (contentType === "application/epub+zip" ? ".epub" : ".pdf");
						await IOUtils.move(path, file);
					}
					// Name the stored file after the item (like Zotero's own rename), unless it is the user's own file
					const A = Zotero.Attachments;
					if ((owned || Zotero.Prefs.get("autoRenameFiles") !== false) && typeof A.getFileBaseNameFromItem === "function") {
						try { options.fileBaseName = A.getFileBaseNameFromItem(parent); } catch (e) { /* keep the original name */ }
					}
					options.file = Zotero.File.pathToFile ? Zotero.File.pathToFile(file) : file;
					const att = await A.importFromFile(options);
					return { key: att.key, contentType: att.attachmentContentType };
				}
				finally {
					if (owned) { try { await IOUtils.remove(file, { ignoreAbsent: true }); } catch (e) { /* temp file */ } }
				}
			},

			// One JSON line per change, in <Zotero data directory>/hc-zotero-mcp/changes.jsonl
			async appendChangeLog(entry) {
				const path = changeLogPath();
				const line = JSON.stringify(entry) + "\n";
				await IOUtils.makeDirectory(changeLogDir(), { ignoreExisting: true, createAncestors: true });
				try {
					await IOUtils.writeUTF8(path, line, { mode: "appendOrCreate" });
				}
				catch (e) {
					// Older IOUtils without "appendOrCreate"
					if (await IOUtils.exists(path)) await IOUtils.writeUTF8(path, line, { mode: "append" });
					else await IOUtils.writeUTF8(path, line);
				}
			}
		};

		return {
			...writeApi,
			async query(sql, params, cols, opts) {
				const out = [];
				const n = cols.length;
				await Zotero.DB.queryAsync(sql, params, {
					noCache: !!opts.noCache,
					debug: false,
					onRow: (row) => {
						const o = {};
						for (let i = 0; i < n; i++) o[cols[i]] = row.getResultByIndex(i);
						out.push(o);
					}
				});
				return out;
			},

			normalize,

			get storageDir() {
				return Zotero.getStorageDirectory().path;
			},

			resolveRelativePath(path) {
				try {
					return Zotero.Attachments.resolveRelativePath(path) || null;
				}
				catch (e) {
					return null;
				}
			},

			joinPath,

			fileInfo(path) {
				try {
					const f = localFile(path);
					if (!f.exists()) return { exists: false, size: null };
					return { exists: true, size: f.isFile() ? f.fileSize : null };
				}
				catch (e) {
					return { exists: false, size: null };
				}
			},

			async readTextPrefix(path, maxBytes) {
				if (!this.fileInfo(path).exists) return null;
				const bytes = await IOUtils.read(path, { maxBytes });
				return new TextDecoder("utf-8").decode(bytes);
			},

			annotationImagePath(libraryID, groupID, key) {
				try {
					const parts = libraryID === Zotero.Libraries.userLibraryID ? ["library"] : ["groups", String(groupID)];
					return this.joinPath(Zotero.DataDirectory.dir, "cache", ...parts, key + ".png");
				}
				catch (e) {
					return null;
				}
			},

			async fulltextItemIDs(term, libraryID) {
				const FT = Zotero.FullText;
				// Zotero 10+: FTS5 index in the attached fulltext.sqlite
				if (FT && typeof FT.findItemsWithContent === "function") {
					const ids = await FT.findItemsWithContent(term, libraryID ?? null);
					if (ids) return ids;
				}
				// Zotero 7–9: word index tables in zotero.sqlite (prefix match on each word)
				const words = term.split(/[^\p{L}\p{N}]+/u).filter(w => w.length >= 2);
				if (!words.length) return null;
				let ids = null;
				for (const w of words) {
					const rows = await this.query(
						"SELECT DISTINCT FIW.itemID FROM fulltextWords W JOIN fulltextItemWords FIW ON FIW.wordID=W.wordID "
						+ "WHERE W.word >= ? AND W.word < ?",
						[w, w + "￿"], ["itemID"], { noCache: false }
					).catch(() => null);
					if (!rows) return null;
					const set = new Set(rows.map(r => r.itemID));
					ids = ids ? ids.filter(id => set.has(id)) : [...set];
					if (!ids.length) break;
				}
				return ids;
			},

			async noteMatchSQL(term) {
				const FT = Zotero.FullText;
				if (FT && typeof FT.getNoteContentSQL === "function") {
					return FT.getNoteContentSQL(term);
				}
				return null;
			},

			info() {
				return {
					server: { name: "hc-zotero-mcp", version: pluginVersion },
					zoteroVersion: Zotero.version,
					dataDir: Zotero.DataDirectory.dir,
					storageDir: Zotero.getStorageDirectory().path,
					linkedAttachmentBaseDir: Zotero.Prefs.get("baseAttachmentPath") || null,
					fulltextIndex: !!(Zotero.FullText && typeof Zotero.FullText.findItemsWithContent === "function") ? "fts5" : "legacy",
					changes: writesEnabled()
						? { allowed: true, library: "My Library only", changeLog: changeLogPath() }
						: { allowed: false, howToAllow: "Zotero: Settings → HC Zotero MCP" }
				};
			}
		};
	}

	return { create };
})();
