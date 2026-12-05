# HC Zotero MCP

A small, fast [MCP](https://modelcontextprotocol.io) server that runs inside Zotero as a plugin. It
lets AI apps on your computer, such as the Claude Desktop app, search your Zotero library, read your
notes and annotations, and find your PDFs on disk.

It is **read-only unless you turn changes on**. With changes on, the AI can also add items (looked up
by DOI, ISBN, arXiv, PubMed or SSRN ID), add notes and tags, file items into existing collections, and
edit fields, in My Library only. See [Letting AI apps change your library](#letting-ai-apps-change-your-library).

Once installed, it serves MCP at:

```
http://127.0.0.1:37119/mcp
```

## Requirements

- **Zotero 10 or newer is strongly recommended.** Zotero 10 has a faster full-text index and
  built-in accent- and case-insensitive search columns, so full-text search is quicker and more
  accurate.
- Zotero 7, 8, and 9 also work. The plugin switches to Zotero's older word index automatically,
  so full-text search is slower and less precise there.
- Zotero 6 and older are **not** supported.
- Windows, macOS, or Linux.
- An AI app installed on your computer, such as the **Claude Desktop app** or Claude Code.
  **AI websites (claude.ai in a browser, ChatGPT, Gemini) can't use this plugin.** See
  [Connect your AI assistant](#connect-your-ai-assistant).

To check your Zotero version:

- **Windows / Linux:** **Help → About Zotero**
- **macOS:** **Zotero → About Zotero**

To update, use **Help → Check for Updates…**, or download the latest version from
<https://www.zotero.org/download/>.

## Install

The download is a `.zip` holding two files:

- `hc-zotero-mcp-<version>.xpi`: the Zotero plugin. Everyone needs this.
- `hc-zotero-mcp-<version>.mcpb`: the Claude Desktop extension. You only need it if you use the
  Claude Desktop app (see [Claude Desktop](#claude-desktop)).

They're zipped because some browsers try to install `.xpi` files as browser extensions, which
won't work.

### Step 1: Download

1. Go to the [Releases page](https://github.com/hc-adz/hc-zotero-mcp/releases/latest).
2. Under **Assets**, click `hc-zotero-mcp-<version>.zip` to download it.

### Step 2: Unzip

**Windows**

1. Open your **Downloads** folder in File Explorer.
2. Right-click `hc-zotero-mcp-<version>.zip` and choose **Extract All…**, then click **Extract**.
3. A folder opens containing the `.xpi` and `.mcpb` files. Leave the window open.

**macOS**

1. Open your **Downloads** folder in Finder.
2. If Safari already unzipped the download, you'll see a `hc-zotero-mcp-<version>` folder with the
   `.xpi` and `.mcpb` inside. Skip to Step 3.
3. Otherwise, double-click `hc-zotero-mcp-<version>.zip`. A folder with both files appears next to it.

**Linux**

1. Open your **Downloads** folder in your file manager, right-click the `.zip`, and choose
   **Extract Here**. You can also run this in a terminal:

   ```bash
   cd ~/Downloads && unzip hc-zotero-mcp-*.zip
   ```

2. If you installed Zotero as a **Flatpak** or **Snap** and the file picker in Step 3 can't see
   your Downloads folder, move the `.xpi` into your home folder first.

### Step 3: Install in Zotero

These steps are the same on all three systems.

1. Open Zotero.
2. Go to **Tools → Plugins**.
3. Click the **gear icon** (⚙) in the top-right of the Plugins window and choose
   **Install Plugin From File…**.
4. Select `hc-zotero-mcp-<version>.xpi` and click **Open**. If Zotero asks for confirmation, click
   **Install**.
5. **HC Zotero MCP** now appears in the plugin list. You don't need to restart Zotero.

> **Upgrading from "Zotero MCP Lite"?** Remove it first in **Tools → Plugins**. Both use port
> 37119, so they can't run at the same time.

### Step 4: Check that it's running

With Zotero open, visit <http://127.0.0.1:37119/health> in your web browser. You should see
something like:

```json
{"status":"ok","server":"hc-zotero-mcp","version":"1.3.0", ...}
```

If the page doesn't load, see [Troubleshooting](#troubleshooting).

**Zotero must be open** whenever you want your AI assistant to use your library.

## Connect your AI assistant

> [!IMPORTANT]
> **This only works with AI apps installed on your own computer.** It can't be used from AI
> websites: **claude.ai in a web browser, ChatGPT, and Gemini on the web can't connect to it.**
> Those services run on their companies' servers, which can't reach Zotero on your computer.
> Use the **Claude Desktop app** (or another app listed below) instead of the website.

### Claude Desktop

The `.mcpb` file from the download is a one-click Claude Desktop extension. You don't need to edit
any settings files or install anything else.

1. Install the Zotero plugin first ([Install](#install), Steps 1–4).
2. Open the **Claude Desktop app**, not claude.ai in your browser.
3. Install the extension, either way:
   - **Double-click** `hc-zotero-mcp-<version>.mcpb`, or
   - In Claude Desktop, open **Settings → Extensions**, then drag the `.mcpb` file into the window.
4. Review the details Claude Desktop shows and click **Install**.
5. Leave the **port** and **access token** settings blank unless you changed them in Zotero
   ([Configuration](#configuration)).
6. Make sure **HC Zotero MCP** is turned on in **Settings → Extensions**.
7. Start a new chat and try: *"Search my Zotero library for articles about active learning."*
8. **Claude will ask for permission** the first time it uses each Zotero tool, for example
   *"Claude wants to use Search Zotero library from HC Zotero MCP"*.
   - For the seven **reading** tools (search, item details, attachments, annotations, collections,
     tags, library info), choose **Always allow**. They can't change anything.
   - For the four **changing** tools (*Add an item to Zotero*, *Edit an item's fields*, *Add a note
     to an item*, *Tag items or add them to collections*), choose **Allow once** each time, so you see
     every change before it happens. They do nothing at all unless you
     [turn changes on](#letting-ai-apps-change-your-library) in Zotero.

Zotero must be open when Claude uses your library. If it isn't, Claude will tell you to open
Zotero; you don't need to restart Claude afterwards.

To update the extension, install the newer `.mcpb` the same way. To remove it, go to
**Settings → Extensions**.

<details>
<summary>Alternative: configure Claude Desktop by hand</summary>

If your version of Claude Desktop doesn't have **Settings → Extensions**, you can connect through
the config file instead. This needs [Node.js](https://nodejs.org) (the LTS version is fine).

1. Install Node.js if you don't have it.
2. In Claude Desktop, open **Settings → Developer → Edit Config**. This opens
   `claude_desktop_config.json`:
   - **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
   - **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
3. Add a `zotero` entry under `mcpServers`. If the file is empty, paste this whole block:

   ```json
   {
     "mcpServers": {
       "zotero": {
         "command": "npx",
         "args": ["-y", "mcp-remote", "http://127.0.0.1:37119/mcp"]
       }
     }
   }
   ```

4. Save the file and restart Claude Desktop.

</details>

> **Don't use Settings → Connectors → "Add custom connector"** for this. Custom connectors are
> reached from Anthropic's servers, so they can't connect to Zotero on your computer.

### Claude Code

Run this in a terminal (any operating system):

```bash
claude mcp add --transport http zotero http://127.0.0.1:37119/mcp
```

### Other apps (Cursor, VS Code, and others)

Most apps that run on your computer accept an HTTP server entry like this:

```json
{ "mcpServers": { "zotero": { "type": "http", "url": "http://127.0.0.1:37119/mcp" } } }
```

Apps that only support stdio can use `npx -y mcp-remote http://127.0.0.1:37119/mcp` as a bridge.

Use `127.0.0.1` rather than `localhost`. The server listens on IPv4 only, and on macOS and Linux
`localhost` often goes to the IPv6 address first.

## Letting AI apps change your library

Changes are **off** by default. To turn them on:

1. In Zotero, open **Edit → Settings** (Windows / Linux) or **Zotero → Settings** (macOS).
2. Choose **HC Zotero MCP** in the list on the left.
3. Tick **Allow AI apps to add and edit items in My Library**. It takes effect immediately; untick it
   to turn changes off again.

With changes on, the AI can:

| Tool | What it does |
|---|---|
| `add_item` | Adds items. It looks up the DOI, ISBN, arXiv ID, PubMed ID or SSRN ID with Zotero's own translators (the same as Zotero's **Add Item by Identifier** button), then tries to attach an open-access PDF. When there's no automatic download, the AI can pass the file itself (see [Attaching your own PDF](#attaching-your-own-pdf-or-epub)). |
| `add_note` | Adds a note to an item. |
| `organize_items` | Adds tags to items and adds items to existing collections. |
| `update_fields` | Edits an item's fields or authors. |

It **can't**:
- delete or trash anything;
- remove tags or take items out of collections;
- create collections;
- touch group libraries.

How adding works:
- **Already in your library?** Nothing is added, and the AI is told which item already has that DOI,
  ISBN, arXiv ID or PubMed ID.
- **Wrong identifier?** The AI also passes the title it expects. If the identifier turns out to belong
  to a different work, nothing is added. The comparison is forgiving, because titles found online are
  often slightly off: typos, British or American spelling, a missing subtitle, a site name on the end,
  or "&" for "and" still count as a match. Short titles (three meaningful words or fewer) must agree
  on every word, since one different word there usually means a different work.
- **Not found by any lookup service, or no identifier?** The item is created from the details the AI
  supplies and tagged **Created from LLM data**, so you can find and check those items later.
  - If the AI's DOI isn't registered at doi.org, it goes in the item's Extra field instead of the DOI
    field.
  - A journal article the AI gave no DOI for (common for older articles) gets the line **No DOI
    provided by LLM** in Extra.
- **Network problem?** Nothing is added; the AI is told to try again later.

### Attaching your own PDF or EPUB

When Zotero can't find a PDF itself (paywalled papers, reports, books), the AI can attach one when it
adds the item, with `attachments` on `add_item`:

- `{ "path": "C:\Users\you\Downloads\paper.pdf" }`: a file already on your computer. Zotero
  copies it into its storage; the original stays where it is.
- `{ "url": "https://example.org/paper.pdf" }`: a direct link to a PDF that needs no login.

Up to 3 files per item, 100 MB each. The plugin checks the file's contents, not its name: only a real
PDF (or an `.epub` that is a real EPUB) is accepted, so a login page saved as `paper.pdf` is refused.
A bad **path** adds nothing at all. A **link** that fails (a login page, a 404) keeps the item and tells
the AI the file wasn't attached. A duplicate item is never added, so its files aren't either. When you
supply a file, Zotero's automatic PDF search is skipped.

Because the AI chooses the path, a tricked AI could try to attach a private PDF, and Zotero would sync
it to zotero.org if you sync files. Keep the tool on **Allow once** and check the `attachments` before
approving. Links must be public http(s) addresses: this computer, private networks and links with a
login in them are refused.

Edits only replace a value that's already filled in if the AI explicitly asks to, and the result shows
the old and new values.

Every change is recorded, one line each, in `hc-zotero-mcp/changes.jsonl` inside your Zotero data
folder (**Settings → Advanced → Files and Folders → Show Data Directory**). Edits include the old
values, so you can put them back by hand.

Changes sync to zotero.org and your other devices like any other edit. Sync isn't a backup: keep a
backup of your Zotero data folder.

> [!WARNING]
> The AI reads text written by other people: abstracts, PDFs and shared notes. That text could try
> to trick it into making changes you didn't ask for. In your AI app, keep the four changing tools on
> **Allow once** (or the equivalent "ask every time" setting), and read each change before approving it.

## Troubleshooting

**The health page doesn't load**

- Make sure Zotero is open and **HC Zotero MCP** is enabled in **Tools → Plugins**.
- Make sure "Zotero MCP Lite" isn't also installed.
- Another program may be using port 37119. To check, open **Tools → Developer → Error Console** in
  Zotero and look for a line starting with `[HC Zotero MCP] Could not listen`. To fix it,
  [change the port](#configuration).
- **Windows only:** Hyper-V, WSL, and Docker sometimes reserve blocks of ports. To see the reserved
  ranges, run this in PowerShell:

  ```powershell
  netsh int ipv4 show excludedportrange protocol=tcp
  ```

  If 37119 falls inside one of the listed ranges, [change the port](#configuration).

**Claude says it can't reach Zotero**

Open Zotero and try again; you don't need to restart Claude. If it still fails, check the
[health page](http://127.0.0.1:37119/health) as described above. If you changed the port or set a
token in Zotero, enter the same values in **Settings → Extensions → HC Zotero MCP**.

**The HC Zotero MCP tools don't appear in Claude**

Make sure you're using the Claude Desktop **app**, not claude.ai in a browser, and that the
extension is turned on in **Settings → Extensions**. Then start a new chat.

**The assistant finds items but can't open the PDFs (macOS)**

macOS may block apps from reading the Documents, Desktop, or Downloads folders. If your Zotero data
or linked files are stored there, open **System Settings → Privacy & Security → Files and Folders**
(or **Full Disk Access**) and allow your AI app.

**Zotero says the plugin isn't compatible**

This plugin supports Zotero 7 through 12. Check your version and update Zotero if needed.

## Tools

All results are compact JSON. The four changing tools are described in
[Letting AI apps change your library](#letting-ai-apps-change-your-library).

| Tool | Purpose |
|---|---|
| `search_items` | Ranked topic search, plus browse/filter when you leave out `query` |
| `get_items` | Full metadata, creators, tags, collections, related items, child notes as plain text, and attachments with file paths. Takes up to 50 keys per call |
| `get_attachments` | Absolute `path`, `exists`, size, content type, `fulltextCachePath` |
| `get_annotations` | Reader highlights, notes, and images, in page order, with comments and tags |
| `list_collections` | Flat list of collections with full paths, keys, and counts |
| `list_tags` | Tags by frequency. Useful for learning the library's vocabulary before a search |
| `library_info` | Libraries, counts, data and storage directories |

The server returns file locations, and the AI client reads the files itself. Every indexed
attachment also has Zotero's own plain-text extract (`fulltextCachePath`), so no PDF parsing is
needed.

### Search

`search_items` looks in titles, abstracts, creators, tags, publication, other fields, notes, PDF
annotations, and Zotero's full-text index:

- **Folding:** matching ignores case and accents, using Zotero's own normalization. `gasevic` finds *Gašević*.
- **Stemming and prefix matching:** `experimental` also finds *experiment* and *experiments*, and `teaching` finds *teach* and *teacher*. A mid-word hit counts for less. Set `stem: false` to turn stemming off.
- **Concepts:** pass `concepts`, a list of concepts where each concept is a list of synonyms, for example `[["experiment","randomized","RCT"],["AI","ChatGPT","LLM"],["teaching","students","classroom"]]`. The tool description tells the model to expand topical questions this way.
- **`query` syntax:** an alternative to `concepts`.
  - Each space-separated term is a concept.
  - Use `"exact phrase"` for phrases.
  - Use `a|b|"c d"` or `a OR b` to give synonyms for one concept.
  - Use `-term` to exclude.
  - Common stopwords are dropped.
- **Best-match ranking (default `mode: "best"`):** items matching every concept come first. They're followed by items matching at least half of the concepts, each flagged with `coverage` (for example `"2/3"`). The response reports `fullMatches`. Use `mode: "all"` for strict AND or `mode: "any"` for OR. Within that, fields are weighted (title > tags > creators > abstract > notes/annotations > publication > full text > other). Several synonyms of one concept hitting the same item add a little extra weight. Each result's `matched` shows which fields each term hit.
- **Screening for recall:** browse a filtered set (for example one year or one collection) with `includeAbstract: true`. Each item comes with its abstract or, if it has none, an `excerpt` from Zotero's extracted full text. The model can then judge relevance itself, which finds items that never use the query's words.
- **Filters:** `collection` (key or name, subcollections included), `tags`, `itemTypes`, `excludeItemTypes`, `yearFrom`/`yearTo`, `addedAfter`, `libraryID`, `includeTrashed`. You can also restrict `fields` (for example `["title","abstract","tags"]`) or set `fulltext: false` for metadata-only matching.
- **Sorting:** `relevance`, `dateAdded`, `dateModified`, `year`, `yearAsc`, or `title`, with `limit`/`offset` paging.

## Safety

- **SELECT only.** Every SQL statement is hard-coded and passed through a guard that rejects anything that isn't a single `SELECT`. The guard checks for write keywords, `PRAGMA`, `ATTACH`, and statement separators. User input only ever reaches SQL as bound parameters. The only values inlined into SQL are integer IDs that have been validated.
- **Changes never use SQL.** When changes are on, they go through Zotero's own object API, the same code Zotero's interface uses, so Zotero's own checks and sync apply as usual. They're off by default, limited to My Library, and only ever add or edit: nothing can be deleted.
- **No new connections.** Queries run on Zotero's own connection (`Zotero.DB`). Zotero opens `zotero.sqlite` with an exclusive lock, so this plugin can't add lock contention or open a competing connection.
- **Files.** With changes off, the plugin never writes files. With changes on, it writes its change log, and Zotero saves any PDF it attaches, as it would for its own **Find Full Text**. When the AI passes a `path`, the plugin reads that file (first to check it is a PDF/EPUB, then Zotero copies it); it never reads other files.
- **Network.** With changes off, the plugin never contacts the internet. Attaching a `url` downloads that link directly from your computer. Adding an item by identifier uses Zotero's translators, which contact services such as Crossref, DataCite, library catalogues and PubMed, and Zotero's open-access PDF search; the plugin also asks doi.org whether a DOI exists. This is the same as using Zotero's own **Add Item by Identifier**.
- **Loopback only.** The socket binds to `127.0.0.1`, so other computers can't reach it. Requests with a non-loopback `Host` header are rejected, which protects against DNS rebinding.
- **Web pages can't call it.** Requests with any non-loopback `Origin` header, including `Origin: null`, are rejected, and the body must be sent as exactly `application/json`, which browsers only allow after a check this server never approves.
- **Optional bearer token.** See [Configuration](#configuration). The token mainly matters if other people use your computer; a program already running as you could also read Zotero's files directly.

## Configuration

Open the Config Editor, change a setting, then restart Zotero:

- **Windows / Linux:** **Edit → Settings → Advanced → Config Editor**
- **macOS:** **Zotero → Settings → Advanced → Config Editor**

Search for `hc-zotero-mcp` to find these settings:

| Pref | Default | Purpose |
|---|---|---|
| `extensions.hc-zotero-mcp.port` | `37119` | Port the server listens on. If you change it, update your AI app too (in Claude Desktop: **Settings → Extensions → HC Zotero MCP → Configure**) |
| `extensions.hc-zotero-mcp.token` | empty | If set, apps must send `Authorization: Bearer <token>`. In Claude Desktop, enter the same token in the extension's settings |
| `extensions.hc-zotero-mcp.allowWrites` | `false` | Allows changes. Easier to set in **Settings → HC Zotero MCP**; takes effect immediately, no restart needed |

The default port, 37119, doesn't collide with Zotero (23119), Better BibTeX, or other Zotero MCP
plugins (23120), and it's outside the Windows ephemeral port range (49152–65535).

## Compatibility

Developed and tested against Zotero 10's schema, which uses an FTS5 full-text index in
`fulltext.sqlite` and normalized search columns. On Zotero 7–9 it falls back automatically to the
legacy word index, and those versions have no normalized columns. Zotero 7 through 12 are allowed.

## Development

Requires Node.js 22.5 or newer.

```bash
node scripts/build.cjs
```

Builds into `dist/`:

- `hc-zotero-mcp-<version>.xpi`: the Zotero plugin, from `plugin/`.
- `hc-zotero-mcp-<version>.mcpb`: the Claude Desktop extension, from `extension/`. It bundles a
  snapshot of the tool list, taken from `plugin/content/tools.js`, so Claude Desktop starts
  cleanly even when Zotero is closed.
- `hc-zotero-mcp-<version>.zip`: the release download, containing both.

```bash
node test/run-node.cjs <dir-with-copy-of-zotero.sqlite-and-fulltext.sqlite> [zoteroDataDir]
```

Runs every reading tool against a *copy* of a database (opened read-only via `node:sqlite`).
`node test/eval-recall.cjs <same dir>` runs a recall benchmark for one conceptual query.

```bash
node test/write-tools.cjs
```

Tests the four changing tools with no Zotero needed: it builds a small Zotero-shaped database and
replaces Zotero's write layer with a fake that records each change instead of making it.

```bash
node test/smoke-live.cjs
```

Runs an end-to-end test against the plugin running in Zotero. It never changes the library. To try
the changing tools by hand, use a separate Zotero profile with its own data directory, never your real
library.

Layout: `plugin/content/tools.js` contains the tool logic and has no I/O of its own: it validates
every change and then hands it to `zenv.js`. `mcp.js` handles JSON-RPC and the MCP protocol.
`zenv.js` adapts the Zotero API, including all writes. `preferences.xhtml` is the settings pane. `http.js` is the async socket server.
`extension/server/index.js` is the Claude Desktop extension: a dependency-free bridge from stdio to
the plugin's HTTP endpoint.
