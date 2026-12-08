# Build Sites Programmatically (BSP)

An API for the Drupal UI when the actual API is MIA.

## Features

- **Containerized Browser Automation**: Headful Chromium runs in Docker via Xvfb + VNC
- **Interactive Login Flow**: Manual authentication with session capture for programmatic reuse
- **REST API**: Full control over browser lifecycle and UI automation
- **VNC Access**: Real-time browser interaction via noVNC web interface
- **Session Persistence**: Browser contexts saved to persistent storage
- **CRUD Operations**: Create, Read, Update, Delete content via UI automation
- **Layout Builder**: Read and bulk-edit placed blocks, staged then published in one commit
- **CSV Import/Export**: Mapping-driven import, filtered export, and reproducible scheduling
- **File Uploads**: Bulk-upload a folder as Drupal media, zipping what the site refuses, with a URL report
- **Redirects**: Create or update URL redirects (Redirect module) in bulk from a CSV, and check each old URL lands
- **AI assistants**: a [plugin and Agent Skill](#-use-with-an-ai-assistant) teach the ChatGPT desktop app (Windows and macOS), Claude Code, Codex and Gemini to drive BSP safely

## Quick Start

### Prerequisites
- Docker & Docker Compose
- Node.js 26 (for local development and JS examples; `nvm use` reads `.nvmrc`)
- Conda/Miniconda (for Python examples)
- A GitHub SSH key with read access to this repo and to the private
  `pu-orfe/bsp-site-schemas` repo (the `schemas/sites` submodule)

### 1. Clone and Configure

```bash
git clone --recurse-submodules git@github.com:pu-shd/bsp.git
cd bsp

# Create your local config, then set BASE_URL (and any headers) in .env
cp example.env .env
```

`.env` is gitignored. The server refuses to start if `BASE_URL` is missing,
malformed, or still the template placeholder. `docker-compose` stops earlier
if `.env` does not exist at all.

### 2. Launch Platform

```bash
# Start the containerized platform
docker-compose up -d

# Check health
curl http://localhost:3000/health
```

> **Port already in use?** The host ports are configurable - set `BSP_API_PORT`,
> `BSP_NOVNC_PORT` and `BSP_VNC_PORT` in `.env`. The examples below use the
> defaults (3000 / 8080). See [Host Ports](#host-ports).

### 3. Authenticate

```bash
# Start interactive browser session
curl -X POST http://localhost:3000/login/interactive

# Open VNC interface in your browser
open http://localhost:8080/vnc.html

# Navigate to your Drupal login page and authenticate

# Save the session
curl -X POST http://localhost:3000/login/save
```

### 4. Use the API

```bash
# Load saved session
curl -X POST http://localhost:3000/login/load

# List content
curl "http://localhost:3000/content?limit=10"

# Get content details
curl "http://localhost:3000/content/detail/123"

# Create new content
curl -X POST -H "Content-Type: application/json" \
  http://localhost:3000/content \
  -d '{"contentType": "article", "fields": {"title": "New Article", "body": "Content here"}}'

# Update content
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{"title": "Updated Title"}'
```

---

## 🤖 Use with an AI assistant

The repo ships a plugin, [`plugins/bsp`](plugins/bsp), whose
[Agent Skill](https://agentskills.io/specification)
([`skills/bsp`](plugins/bsp/skills/bsp/SKILL.md)) teaches an assistant to
run BSP safely: site instances and sign-in, the API, the bulk scripts (dry
run, then a canary, then the rest), redirects, uploads and site schemas. The
skill never handles passwords. A person still signs in, through noVNC or,
in native mode, a browser window.

The assistant runs BSP's commands for you, so it needs a local session with
a shell on a machine that has this repo and either Chrome or Edge
([native mode](#native-mode-no-docker)) or Docker. **ChatGPT in a browser tab
can't use it:** it has no way to reach BSP on your machine. Every route below
reads the plugin straight from this repo or your clone; nothing is published.

### ChatGPT desktop app (Windows and macOS)

**Windows, in one step.** Open **Command Prompt** (not PowerShell) and run:

```
cd /d %USERPROFILE%
curl.exe -fLo bsp.zip https://github.com/pu-shd/bsp/archive/refs/heads/main.zip
tar -xf bsp.zip
del bsp.zip
cd bsp-main
setup-windows.cmd
```

`setup-windows.cmd` uses only tools built into Windows 10 (1803 and later)
and 11. It needs no admin rights, Git, Docker or PowerShell scripts. It
downloads only what is missing:

- **Node 26:** an installed Node 26 is used as is. Otherwise it downloads the
  official portable Node into `bsp-main\node` and checks its SHA-256. PATH and
  the registry are not changed.
- **BSP's runtime packages:** `npm ci --omit=dev`, without Playwright's
  browsers. BSP uses the Edge (or Chrome) you already have.
- **Plugin:** it adds BSP to your personal plugin list (step 2 below).

Run `setup-windows.cmd --dry-run` first to see what it would do. Rerunning it
is safe. If Windows refuses to run the downloaded Node, your organization
blocks programs in user folders; ask IT to install Node 26, then rerun. Then
create a site file as in [Native mode](#native-mode-no-docker), and continue
at step 3. Use `scripts\bsp-site.cmd` in place of `node scripts/bsp-site.js`.
The zip leaves out the private `schemas/sites` submodule. Uploads that need a
site schema require a clone with access to it.

**macOS, or by hand:**

1. Install Node 26 and Git, and Google Chrome on macOS (Windows already has
   Edge). Clone this repo **inside your home folder** (for example
   `Documents`), run `npm ci` there as in
   [Native mode](#native-mode-no-docker), and set up a site with
   `BSP_RUNTIME=native`. Docker Desktop is not needed.
2. In the clone, run:

   ```
   node scripts/install-chatgpt-plugin.js
   ```

   This adds BSP to your personal plugin list,
   `~/.agents/plugins/marketplace.json` (`%USERPROFILE%\.agents\plugins\` on
   Windows). It keeps any other entries. Use `--dry-run` to preview it, or
   `--uninstall` to remove it.
3. Restart the ChatGPT desktop app, open **Plugins**, and install **bsp** from
   the **Personal** marketplace.
4. Start a **local** Work session (or the Codex view), open your BSP clone as
   the folder, and ask for the change, for example "check the session on
   orfe".

If you use the Codex CLI, `codex plugin marketplace add <clone>` followed by
`codex plugin add bsp@bsp-local` does the same, and also works for a clone
outside your home folder.

**Allow local network access.** Codex runs commands in a sandbox that, by
default, blocks the network, including `localhost` and the Docker socket.
That applies in the ChatGPT desktop app and in the CLI. BSP calls then fail
with `no BSP instance answered`, `curl` exit code 7 or `permission denied ...
docker.sock`, even though BSP is running. Either approve those commands when
asked, or allow network access in `~/.codex/config.toml`:

```toml
[sandbox_workspace_write]
network_access = true
```

### Other assistants

**Working inside this repo:** nothing to install on macOS or Linux. Claude
Code finds the skill in `.claude/skills/`. Codex, Gemini CLI and other agents
that read `.agents/skills/` find it there. Both are links to
`plugins/bsp/skills/bsp`, so edit only that folder. (Windows checkouts turn
these links into plain files; use the plugin instead.)

**Using it from another project:**

| Assistant | How |
|-----------|-----|
| Claude Code | `/plugin marketplace add pu-shd/bsp`, then `/plugin install bsp@pu-shd-bsp` (or `/plugin install bsp --marketplace pu-shd/bsp`) |
| Codex | `gh skill install pu-shd/bsp bsp --agent codex --scope user` |
| Gemini CLI | `gemini skills install https://github.com/pu-shd/bsp.git --path plugins/bsp/skills/bsp` |
| Other agents | `gh skill install pu-shd/bsp bsp --agent <agent>` (`gh skill install --help` lists them) |

`gh skill` needs GitHub CLI 2.90 or later.

`node scripts/package-skill.js --check` validates the skill against the Agent
Skills rules (name, description length, no unreferenced files). The unit tests
also check that every script, option and endpoint the skill names still
exists.

---

## 📋 API Reference

### Complete Endpoint Table

| Endpoint | Method | Description | Auth Required |
|----------|--------|-------------|---------------|
| **Health & Status** ||||
| `/health` | GET | Service health check | No |
| `/playwright/ready` | GET | Browser readiness status | No |
| **Authentication** ||||
| `/login/interactive` | POST | Launch interactive browser session | No |
| `/login/navigate` | POST | Navigate to default login URL | Yes |
| `/login/check` | GET | Verify authentication status | Yes |
| `/login/save` | POST | Save current session to storage | Yes |
| `/login/load` | POST | Load saved session from storage | No |
| **Content Discovery** ||||
| `/content/types` | GET | Query available content types | Yes |
| `/content` | GET | List content with pagination | Yes |
| `/content/detail/:nodeId` | GET | Get detailed content by node ID | Yes |
| **Content Modification** ||||
| `/content` | POST | Create new content | Yes |
| `/content/:nodeId` | PUT | Update content by node ID | Yes |
| **Media** ||||
| `/media/:mediaType` | POST | Upload one file as new media (raw body) | Yes |
| **Redirects** ||||
| `/redirects?source=<path>` | GET | Find the redirects for an old URL or path | Yes |
| `/redirects` | PUT | Create a redirect, or point the existing one at a new destination | Yes |
| **Layout Builder** ||||
| `/layout/:nodeId/blocks` | GET | List blocks placed in a node's layout | Yes |
| `/layout/:nodeId/block/:delta/:region/:uuid` | GET | Read a block's configuration | Yes |
| `/layout/:nodeId/block/:delta/:region/:uuid` | PUT | Update a block's configuration (staged) | Yes |
| `/layout/:nodeId/save` | POST | Persist staged layout changes | Yes |
| `/layout/:nodeId/discard` | POST | Drop staged layout changes | Yes |
| **Debug** ||||
| `/debug/screenshot` | GET | Capture current page screenshot | Yes |
| `/debug/page` | GET | Get current page information | Yes |

---

## 🏗️ CRUD Operations

### Prerequisites

All CRUD operations require an authenticated admin session:
1. Configure `BASE_URL` in `.env` file (e.g., `BASE_URL=https://your-drupal-site.com`)
2. Start interactive session: `POST /login/interactive`
3. Authenticate via VNC interface
4. Verify: `GET /login/check` returns `{"authenticated": true, "adminAccess": true}`

---

### Create

Create new content by specifying a content type and field values. The API validates that the content type exists and that all required fields are provided before creating the content.

**Endpoint:** `POST /content`

**Request Body:**
```json
{
  "contentType": "article",
  "fields": {
    "title": "New Article Title",
    "body": "Article body content goes here",
    "status": true
  }
}
```

**Content Type Validation:**

Before creating content, the API queries available content types and validates that the requested type exists. Use `GET /content/types` to discover available types.

**Required Fields Validation:**

The API loads the schema for the specified content type and validates that all required fields are provided. If any required fields are missing, the request will fail with a descriptive error message.

**Content Type Schemas:**

Schemas define the fields, selectors, types, and requirements for each content type. They are stored in the `schemas/` directory as JSON files named by content type machine name (e.g., `schemas/article.json`, `schemas/event.json`).

**Schema Behavior:**
- **If schema exists**: The API validates required fields before submission and uses exact field selectors
- **If schema is missing**: The API uses best-effort field matching based on field names and IDs
- Schemas are optional but recommended for reliable field validation and accurate field targeting

**Schema Structure:**
```json
{
  "contentType": "article",
  "description": "Schema for Article content type",
  "fields": {
    "title": {
      "selector": "[name=\"title[0][value]\"]",
      "type": "text",
      "required": true,
      "label": "Title"
    },
    "body": {
      "selector": "[name=\"body[0][value]\"]",
      "type": "textarea",
      "required": false,
      "label": "Body"
    }
  }
}
```

**Creating Custom Schemas:**

1. Query your content type's creation form to identify field names
2. Create a JSON file in `schemas/` named `{contentType}.json`
3. Define each field with its selector, type, and whether it's required
4. The API will automatically load and use the schema for validation

Put the file directly in `schemas/`. Files under `schemas/sites/<hostname>/`
are not read by the node loader yet; only media uploads use them (see
[Schema System](#schema-system)).

**Supported Field Types:**
- `text` - Single-line text input
- `textarea` - Multi-line text area
- `date` - Date input (YYYY-MM-DD format)
- `time` - Time input (HH:MM format)
- `checkbox` - Boolean checkbox
- `select` - Dropdown selection

**Examples:**

**Create an Article:**
```bash
curl -X POST -H "Content-Type: application/json" \
  http://localhost:3000/content \
  -d '{
    "contentType": "article",
    "fields": {
      "title": "My New Article",
      "body": "This is the article content.",
      "status": true
    }
  }'
```

**Create a Page:**
```bash
curl -X POST -H "Content-Type: application/json" \
  http://localhost:3000/content \
  -d '{
    "contentType": "page",
    "fields": {
      "title": "About Us",
      "body": "Information about our organization."
    }
  }'
```

**Create an Event:**
```bash
curl -X POST -H "Content-Type: application/json" \
  http://localhost:3000/content \
  -d '{
    "contentType": "event",
    "fields": {
      "title": "Annual Conference 2025",
      "body": "Join us for our annual conference.",
      "event_date": "2025-12-31",
      "location": "Conference Center",
      "status": true
    }
  }'
```

**Success Response:**
```json
{
  "success": true,
  "nodeId": 456,
  "contentType": "article",
  "message": "Content created successfully with node ID 456",
  "redirectUrl": "https://your-site.com/node/456",
  "filledFields": [
    {"field": "title", "value": "My New Article", "type": "text"},
    {"field": "body", "value": "This is the article content.", "type": "textarea"},
    {"field": "status", "value": true, "type": "checkbox"}
  ],
  "skippedFields": []
}
```

**Error Response (Missing Required Fields):**
```json
{
  "success": false,
  "error": "Missing required fields: title",
  "contentType": "article"
}
```

**Error Response (Invalid Content Type):**
```json
{
  "success": false,
  "error": "Content type \"invalid_type\" not found. Available types: article, page, event, news",
  "contentType": "invalid_type"
}
```

**Default Values:**

Fields not specified in the request will retain their default values from the Drupal form (e.g., a checked "Published" checkbox will remain checked unless you explicitly set `"status": false`).

**Executable Example:**

See `examples/create-content.js` for a complete working example that demonstrates:
- Loading an authenticated session
- Querying available content types
- Creating content with validation
- Verifying the created content

```bash
# Run the example (requires authenticated session)
CONTENT_TYPE=article node examples/create-content.js

# Create an event
CONTENT_TYPE=event node examples/create-content.js
```

---

### Read

#### List Content

**Query content with pagination and filtering:**

```bash
# Get 10 most recent items
curl "http://localhost:3000/content?limit=10"

# Get 5 news items
curl "http://localhost:3000/content?limit=5&type=news"

# Get page 2 with 20 items per page
curl "http://localhost:3000/content?limit=20&page=2"
```

**Parameters:**
- `limit` (optional): Items per page (1-100, default: 10)
- `type` (optional): Filter by content type (e.g., "news", "page", "event")
- `page` (optional): Page number (1-based, default: 1)

**Response:**
```json
{
  "success": true,
  "content": [
    {
      "id": 123,
      "title": "Article Title",
      "type": "Article",
      "status": "Published",
      "author": "admin",
      "updated": "01/15/25 - 2:30 pm",
      "editUrl": "/node/123/edit",
      "viewUrl": "/node/123"
    }
  ],
  "count": 10,
  "pagination": {
    "currentPage": 1,
    "hasNextPage": true,
    "totalPages": 46
  }
}
```

#### Get Content Details

**Retrieve detailed field information for a specific node:**

```bash
curl "http://localhost:3000/content/detail/123"
```

**Response:**
```json
{
  "success": true,
  "content": {
    "nodeId": 123,
    "title": "Article Title",
    "url": "https://example.com/node/123/edit",
    "interface": "edit",
    "data": {
      "title": "Article Title",
      "body[0][value]": "Article content...",
      "status[value]": "1",
      "field_custom[0][value]": "Custom value"
    },
    "extractedAt": "2025-01-15T12:00:00.000Z"
  }
}
```

**Features:**
- Attempts edit interface first for full field access
- Falls back to view interface if edit access denied
- Uses content type schemas when available
- Returns all form fields with their current values

#### Discover Content Types

**Query available content types:**

```bash
curl "http://localhost:3000/content/types"
```

**Response:**
```json
{
  "success": true,
  "contentTypes": [
    {
      "name": "Article",
      "machineName": "article",
      "description": "Use articles for time-sensitive content"
    },
    {
      "name": "Event",
      "machineName": "event",
      "description": "Calendar events"
    }
  ],
  "count": 2,
  "source": "admin"
}
```

---

### Update

**Update content fields by node ID:**

```bash
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{
    "title": "Updated Title",
    "body[0][value]": "Updated content",
    "status[value]": "1"
  }'
```

**Request Body:**
- JSON object with field names as keys and new values as values
- Field names match Drupal form field names (e.g., `title`, `body[0][value]`, `field_custom[0][value]`)
- Values can be strings, numbers, or booleans depending on field type

**Response:**
```json
{
  "success": true,
  "nodeId": 123,
  "message": "Content 123 updated successfully",
  "updatedFields": [
    {
      "field": "title",
      "value": "Updated Title"
    },
    {
      "field": "body[0][value]",
      "value": "Updated content"
    }
  ],
  "skippedFields": [],
  "redirectUrl": "https://example.com/node/123"
}
```

#### Update Examples

**Update text fields:**
```bash
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{
    "title": "New Title",
    "field_subtitle[0][value]": "New Subtitle"
  }'
```

**Update checkbox (publish/unpublish):**
```bash
# Publish
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{"status[value]": "1"}'

# Unpublish
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{"status[value]": "0"}'
```

**Update multiple fields:**
```bash
curl -X PUT -H "Content-Type: application/json" \
  http://localhost:3000/content/123 \
  -d '{
    "title": "Updated Event",
    "field_event_date[0][value][date]": "2025-02-15",
    "field_location[0][value]": "Conference Room A",
    "status[value]": "1"
  }'
```

#### Field Resolution Strategy

The update API uses smart field resolution:

1. **Schema-based** (if schema exists in `schemas/` directory):
   - Uses precise selectors from schema files
   - Knows field types (text, checkbox, select, date, etc.)

2. **Fallback patterns** (if no schema):
   - Tries common Drupal patterns: `fieldname[0][value]`
   - Tests multiple selector variations
   - Auto-detects checkbox fields

3. **Alternative selectors**:
   - `[name="fieldname"]`
   - `[name="fieldname[value]"]`
   - `[id*="fieldname"]`
   - `[name*="fieldname"]`

#### Supported Field Types

- **text**: Single-line text fields
- **textarea**: Multi-line text fields
- **checkbox**: Boolean fields (published, featured, etc.)
- **select**: Dropdown/select fields
- **date**: Date fields
- **time**: Time fields

#### Error Handling

- Fields that cannot be found are skipped and reported in `skippedFields`
- Returns detailed field-level feedback for debugging
- Update succeeds even if some fields are skipped
- Check `skippedFields` array to see what couldn't be updated

**Example with skipped fields:**
```json
{
  "success": true,
  "nodeId": 123,
  "updatedFields": [
    {"field": "title", "value": "New Title"}
  ],
  "skippedFields": [
    {"field": "nonexistent_field", "reason": "Field not found"}
  ]
}
```

#### Complete Update Example Script

See `examples/update-content.js` for a complete workflow:

```bash
# Run the example
NODE_ID=123 node examples/update-content.js
```

The example demonstrates:
- Loading authenticated session
- Fetching current content details
- Applying updates
- Verifying changes

---

### Bulk Unpublish Events

`examples/unpublish-events.js` finds every published event node and unpublishes
it by clearing the node form's **Published** checkbox (`status[value]`).

It is a **dry run by default** - it lists what it would change and touches
nothing until you pass `--execute`.

```bash
# 1. See what would be unpublished (no changes)
node examples/unpublish-events.js

# 2. Sanity-check a single node first
node examples/unpublish-events.js --execute --nodes 123

# 3. Unpublish everything it found
node examples/unpublish-events.js --execute --report unpublish-report.json
```

**Options:**

| Option | Description |
|--------|-------------|
| `--execute` | Apply the changes (default is a dry run) |
| `--type <name>` | Content type label or machine name (default: `events`, `ps_events`, `event`) |
| `--nodes <ids>` | Comma-separated node IDs; restricts the run to these nodes |
| `--max <n>` | Safety cap on how many nodes may be unpublished (default: 500) |
| `--delay <ms>` | Delay between node updates (default: 1500) |
| `--page-size <n>` | Items per `admin/content` page request (default: 50, max 100) |
| `--report <path>` | Write a JSON report of the run |
| `--api <url>` | API base URL (default: `$API_BASE` or `http://localhost:3000`) |

**Safety behaviour:**
- Only rows whose type matches *and* whose status is `Published` are selected.
- A node is counted as unpublished only when the API reports `status[value]` in
  `updatedFields`; a skipped field is reported as a failure, not a success.
- A failed node does not abort the run; failures are listed at the end and the
  script exits non-zero.

---

### Delete (Not Yet Implemented)

Coming soon.

---

## 🧱 Layout Builder

Drupal's Layout Builder places configurable blocks into a node's layout. BSP
addresses each block the way Layout Builder does - by **section delta**,
**region**, and **UUID** - and exposes the block's own configuration form.

### Staged vs. saved

Layout Builder writes edits to a per-user tempstore. A block update changes
nothing on the live page until the layout is saved. That is deliberate: it lets
you stage many block edits and publish them in a single commit, or walk away
from a half-finished batch without touching the live site.

```
PUT  /layout/1/block/2/content/<uuid>     -> staged (live page unchanged)
PUT  /layout/1/block/2/content/<uuid>     -> staged
POST /layout/1/save                       -> all staged edits go live at once
POST /layout/1/discard                    -> staged edits thrown away
```

Pass `?save=true` on a block update to stage and save in one call.

### Discovering blocks

```bash
curl "http://localhost:3000/layout/1/blocks"
```

```json
{
  "success": true,
  "nodeId": "1",
  "blocks": [
    {
      "uuid": "cd8dc15d-e080-4765-9ffe-8d4a417ca4ff",
      "delta": 2,
      "region": "content",
      "pluginId": "ps_events_list_conference",
      "label": "001 - Sherrerd Hall",
      "preview": "001 - Sherrerd Hall ORFE Advisers: TBD ..."
    }
  ],
  "count": 8
}
```

`pluginId` and `label` are read straight from the layout markup, which makes
them cheap filters for "every block of this type". Add `?fields=true` to also
list each block's configurable field names - that costs one page load per block.

### Reading and updating a block

```bash
# Read every field on the block's configure form
curl "http://localhost:3000/layout/1/block/2/content/<uuid>"

# Update fields (staged)
curl -X PUT -H "Content-Type: application/json" \
  "http://localhost:3000/layout/1/block/2/content/<uuid>" \
  -d '{"settings[label]": "New label"}'

# Publish everything staged so far
curl -X POST "http://localhost:3000/layout/1/save"
```

Field names are the raw Drupal form names, as returned by the block read
endpoint (`settings[label]`, `settings[ps_core_description][value]`, ...).
Block forms are plugin-defined, so there is no schema to consult - the field
type is inferred from the rendered widget, including CKEditor-backed textareas.

### Bulk Block Updates

`examples/update-layout-blocks.js` applies field values across every block in a
layout that matches a filter. It stages all matching blocks, then saves once. If
any block fails to stage, the layout is **not** saved and staged changes are
discarded, so the live layout is left exactly as it was.

```bash
# Inspect: which blocks match, and what the field currently holds
node examples/update-layout-blocks.js --node 1 \
  --plugin ps_events_list_conference \
  --field 'settings[ps_core_description][value]'

# Apply the same value to every matching block
node examples/update-layout-blocks.js --node 1 \
  --plugin ps_events_list_conference \
  --field 'settings[ps_core_description][value]' \
  --value '<ul><li>ORFE Advisers: TBD</li><li>PhD Candidates / Graduate Students: TBD</li></ul>' \
  --execute --report layout-report.json
```

| Option | Description |
|--------|-------------|
| `--node <id>` | Node whose layout to edit (required) |
| `--plugin <id>` | Only blocks with this block plugin ID |
| `--label <text>` | Only blocks whose admin label contains this text (case-insensitive) |
| `--uuids <list>` | Comma-separated block UUIDs |
| `--field <name>` | Field to set (repeatable, pairs with `--value`) |
| `--value <text>` | Value for the preceding `--field` |
| `--value-file <path>` | Read the preceding field's value from a file |
| `--execute` | Apply the changes (default is a dry run) |
| `--keep-staged` | On failure, leave staged changes instead of discarding |
| `--report <path>` | Write a JSON report of the run |

A `--field` with no `--value` inspects that field instead of changing it.

---

## 📤 File Uploads (Media)

BSP can upload files (docx, pdf, ...) through Drupal's media add form
(`/media/add/<type>`) and report where each one landed.

### Site schema

Upload rules come from the site schema
`schemas/sites/<BASE_URL host>/<mediaType>.json`. Example:
`kornhauser.princeton.edu/document.json`. It gives the file input selector,
the site's size cap and allowed extensions, and whether to zip files that
break them:

```json
{
  "contentType": "document",
  "entityType": "media",
  "site": "kornhauser.princeton.edu",
  "addPath": "media/add/document",
  "upload": { "maxBytes": 31457280, "allowedExtensions": ["pdf", "docx", "zip"], "zipFallback": true },
  "fields": {
    "name": { "selector": "[name=\"name[0][value]\"]", "type": "text", "required": true },
    "file": { "selector": "input[type=\"file\"][name=\"files[field_document_0]\"]", "type": "file", "required": true }
  }
}
```

Without a site schema, the API uses the first file input on the form and
Drupal core field names. The bulk script needs the schema for its rules.

### Bulk upload a folder

`examples/upload-documents.js` uploads every file in a folder, subfolders
included. It is a **dry run by default**: it plans each file, zips what needs
zipping (so the sizes are real), and writes the report, but uploads nothing.

```bash
# 1. See what would happen to each file
node examples/upload-documents.js --dir ~/Documents/to-upload

# 2. Canary one file
node examples/upload-documents.js --dir ~/Documents/to-upload --execute --limit 1

# 3. Upload the rest, skipping what the report already lists as uploaded
node examples/upload-documents.js --dir ~/Documents/to-upload --execute --resume
```

For each file:

- An allowed type at or under the size cap is uploaded as-is.
- Any other file is zipped to `<name>.zip` when `zipFallback` is on. If the
  zip is still over the cap, the file fails with that reason.
- Hidden and system files (`.DS_Store`, `~$` Office lock files, ...) are skipped.

Each media item is **named for its content**, falling back to the file name
without its extension:

| File | Name taken from |
|------|-----------------|
| `.pptx` | First slide's title placeholder, else its largest text |
| `.docx` | Title or Heading 1 paragraph, else document properties, else first line |
| `.pdf` | Largest text on page 1 (page 2 after a library cover sheet), else PDF metadata, else first line |
| `.html` | `<title>`, else first `<h1>` |
| `.txt`, `.doc` | First line (`.doc` needs macOS `textutil`) |

PDF titles need poppler's `pdftotext` on the machine running the script
(`brew install poppler`, or `apt-get install poppler-utils`). Without it,
PDFs fall back to the file name and the report says so. Tool defaults such as
"PowerPoint Presentation", lone words, and body text are rejected.

Run the dry run first and review the `name` column. To fix names, copy the
report, edit the `name` cells you want changed, and pass the copy with
`--names`; blank cells keep the extracted name.

The report (`upload-report.csv` by default) has one row per file:

| Column | Meaning |
|--------|---------|
| `file` | Path relative to `--dir` |
| `original_url` | From `--sources`: where the file used to live (for redirects) |
| `status` | `uploaded`, `failed`, `skipped`, `unverified`, or `planned` (dry run) |
| `url` | Public URL of the stored file |
| `name` | Media name used |
| `name_source` | Where the name came from, e.g. `first slide title`, `file name`, `override` |
| `media_id` | ID of the new media entity |
| `uploaded_as` | File name sent, e.g. `data.sav.zip` |
| `size_bytes` | Original size |
| `note` | Why it failed or was skipped, whether it was zipped, URL check result |

The report is rewritten after every file, so an interrupted run keeps what it
did. `unverified` means Save was sent but the result page could not be read,
so the media may exist. `--resume` never re-sends these; check the site, then
fix the row by hand. After an upload, the script sends a HEAD request to the URL (with
`EXTRA_HTTP_HEADERS`) and notes any non-2xx answer. A failed file does not stop
the run. The script exits non-zero if any file failed.

| Option | Description |
|--------|-------------|
| `--dir <path>` | Folder to upload (required) |
| `--type <name>` | Media type (default: `document`) |
| `--schema <path>` | Schema with the upload rules (default: the site schema) |
| `--no-recursive` | Only the folder itself |
| `--execute` | Upload (default is a dry run) |
| `--published` / `--unpublished` | Force the published state, on forms that have a Published checkbox |
| `--name-from <x>` | `content` (default), `filename`, or `none` (let Drupal name it; fails where the form requires a name, such as kornhauser) |
| `--names <csv>` | Name overrides: `file` and `name` columns, e.g. an edited copy of the report |
| `--sources <csv>` | `file` and `original_url` columns, copied into the report |
| `--exclude <path>` | Leave out a file, by relative path or base name (repeatable) |
| `--limit <n>` | Only the first n files that need uploading |
| `--resume` | Skip files the report lists as uploaded |
| `--delay <ms>` | Delay between uploads (default: 1500) |
| `--report <path>` | CSV report path (default: `upload-report.csv`) |
| `--no-verify` | Skip the HEAD check on each URL |
| `--api <url>` | API base URL |

### Upload one file

```bash
curl -X POST -H "Content-Type: application/octet-stream" \
  --data-binary @report.pdf \
  "http://localhost:3000/media/document?filename=report.pdf&name=Annual%20Report&published=false"
```

`filename` is required and must be a bare file name. `name` and `published`
are optional. The body limit is 50 MB, the most Playwright can attach in one
call; the site's own cap is usually lower.

```json
{
  "success": true,
  "mediaId": 42,
  "fileUrl": "https://kornhauser.princeton.edu/sites/g/files/.../files/2026-12/report.pdf",
  "mediaUrl": "https://kornhauser.princeton.edu/media/42",
  "skippedFields": []
}
```

A file the site rejects returns HTTP 422 with Drupal's message in `error`.

---

## ↪️ Redirects

BSP can manage URL redirects through the contrib Redirect module's admin
pages (`/admin/config/search/redirect`). The module's forms are the same on
every site, so no site schema is needed. Set `BASE_URL` to the site that
should answer the old URLs, and log in as a user who may administer redirects.

Matching follows the module: letter case is ignored, and so is a trailing
slash on the request. BSP stores the source percent-decoded and without
leading or trailing slashes (a source stored with a trailing slash would never
match), and trims the slash from an existing source when it updates one.
Drupal also reads a literal `+` in a request path as a space, so BSP stores
`+` as a space; an encoded `%2B` stays a plus. So
`http://site/%7Euser/a%20b.pdf`, `/~user/a+b.pdf`, `/~user/a b.pdf` and
`/~User/A B.pdf/` are one redirect. Query strings are not supported.

### Create or update one redirect

```bash
curl -X PUT -H "Content-Type: application/json" http://localhost:3000/redirects \
  -d '{"source": "/~user/old.pdf", "destination": "https://new.example.edu/files/old.pdf"}'
```

| Field | Notes |
|-------|-------|
| `source` | Old URL or path on the `BASE_URL` site (required) |
| `destination` | Absolute http(s) URL, or a site path beginning with `/` (required) |
| `statusCode` | 300-305 or 307 (default: 301) |
| `enabled` | Default: `true` |
| `keep` | Destination prefixes: an existing redirect that points under one of them is left alone (`"action": "kept"`) |

If no redirect has the source, one is created. If one does, it is pointed at
the destination. The response says which, in `action`: `created`, `updated`,
`unchanged` or `kept`, with the redirect `id` and any `previousDestination`. A
failed save returns HTTP 422 with Drupal's message in `error`. When Save was
sent but the result could not be read, the response has `possiblySaved: true`;
check the site before retrying.

`GET /redirects?source=/~user/old.pdf` lists the matching redirects without
changing anything.

### Bulk redirects from a CSV

`examples/sync-redirects.js` reads a CSV of old and new URLs (default columns
`old_url` and `new_url`) and sends one redirect per distinct source path. When
the CSV has a `status` column, only rows with status `redirect` are sent (change
this with `--only`); the others are reported as skipped, with their status and
`note` as the reason. Rows that give one path two destinations fail rather
than guess.

After each redirect is saved, every old URL in its group is requested and
followed through same-site hops (such as http to https) to confirm it lands on
the destination.

```bash
# 1. See what would be sent
node examples/sync-redirects.js --map redirect-map.csv

# 2. Canary one path
node examples/sync-redirects.js --map redirect-map.csv --execute --limit 1

# 3. The rest, skipping what the report already lists as done
node examples/sync-redirects.js --map redirect-map.csv --execute --resume \
  --keep-existing-to https://new.example.edu
```

The report (`redirect-report.csv`) has one row per CSV row:

| Column | Meaning |
|--------|---------|
| `old_url` | Old URL from the CSV |
| `source_path` | The path Drupal matches |
| `new_url` | Destination |
| `status` | `created`, `updated`, `unchanged`, `kept`, `skipped`, `failed`, `planned` (dry run) or `unverified` |
| `redirect_id` | The redirect's id (`/admin/config/search/redirect/edit/<id>`) |
| `previous_destination` | Where an updated or kept redirect pointed before |
| `verified` | `yes` when the old URL lands on the destination, `no` when not |
| `note` | Reason for a skip or failure, and anything else worth checking |

The script exits non-zero if any row failed, is unverified, or did not land on
its destination.

| Option | Description |
|--------|-------------|
| `--map <csv>` | CSV of redirects (required) |
| `--site <host>` | Site the old URLs belong to (default: the `BASE_URL` host); rows for other hosts are skipped |
| `--from-column`, `--to-column` | Old URL and destination columns (default: `old_url`, `new_url`) |
| `--status-column <name>`, `--only <value>` | Send only rows with this status (default: `status` column, value `redirect`) |
| `--keep-existing-to <url>` | Leave existing redirects to this prefix alone (repeatable) |
| `--status-code <n>` | Redirect status (default: 301) |
| `--execute` | Change the site (default is a dry run) |
| `--limit <n>` | Only the first n paths that need sending |
| `--resume` | Skip rows the report already lists as done |
| `--delay <ms>` | Delay between redirects (default: 1000) |
| `--report <path>` | CSV report path (default: `redirect-report.csv`) |
| `--no-verify` | Skip requesting each old URL |
| `--verify-only` | Only check the report's old URLs again, without `--map` and without changing the site |
| `--api <url>` | API base URL |

A CDN may keep serving a cached 404 for an old URL for a while after its
redirect is created. Run `--verify-only` once the cache has expired to update
the `verified` column.

---

## 🔧 Authentication & Session Management

### Interactive Login Flow

**Two navigation approaches:**

1. **Manual Navigation (Recommended)**
   - Browser starts with `about:blank`
   - Manually navigate to login page
   - Avoids automation detection
   - Best for sites with bot protection

2. **Programmatic Navigation**
   - API navigates to `DEFAULT_LOGIN_URL`
   - Faster for development/testing
   - May trigger bot detection

**Complete flow:**

```bash
# 1. Launch browser
curl -X POST http://localhost:3000/login/interactive

# 2. Navigate (choose one):
#    Option A: Manual via VNC at http://localhost:8080/vnc.html
#    Option B: Programmatic
curl -X POST http://localhost:3000/login/navigate

# 3. Complete login via VNC interface

# 4. Save session
curl -X POST http://localhost:3000/login/save
```

### Session Persistence

**Save session:**
```bash
curl -X POST http://localhost:3000/login/save
```

**Load session:**
```bash
curl -X POST http://localhost:3000/login/load
```

**Storage:** Sessions saved to `storage/storageState.json` (gitignored for security)

**Note:** Session files contain authentication cookies and may become stale. Re-authenticate if operations fail.

### Session Keepalive

**Automatic Keepalive (Internal):**

The keepalive starts when a session is loaded and keeps both the site's
Drupal session and the identity provider's login (CAS or Entra) alive.

Each pass, every 20 minutes by default (with +-20% jitter):

1. **Check the session with a request, not a page load.** BSP requests
   `KEEPALIVE_PATH` (default `/admin/content`) using the browser's cookies,
   without following redirects. The working page is never reloaded or
   navigated, so a running batch is not disturbed.
   - HTTP 200 means logged in.
   - A redirect to the sign-in path or the provider, or a 401/403, means logged out.
   - Anything else (network error, 5xx) is **uncertain**.
2. **Sign in again silently when logged out.** On a separate page, BSP opens
   `SSO_LOGIN_PATH` (default `/cas`) and follows it through the provider and
   back. While the provider's login is good this needs no prompt. BSP clicks
   only a positively identified "Stay signed in?" or Duo "trust this browser"
   prompt.
3. **Refresh the provider login.** Every `SSO_REFRESH_MINUTES` (default 60),
   step 2 runs even when the site session is fine, so the provider login
   doesn't idle out.
4. **Save after every confirmed pass.** Sites and providers rotate their
   cookies. `storageState.json` is written atomically and readable only by
   its owner. The provider cookies alone are also written to the shared
   folder (see [One instance per site](#one-instance-per-site)).

**When a person is needed.** BSP never types a password or answers MFA. If
the provider shows a sign-in, MFA, account-picker or error page, BSP leaves
that page at `about:blank` (so a half-started sign-in can't send an MFA push)
and reports `needs-login`. It keeps checking. If another site instance saves
a newer shared sign-in, the next pass picks it up and signs in.

**Uncertain is not logged out.** BSP keeps the saved session and checks
again. After `KEEPALIVE_MAX_FAILURES` uncertain checks in a row, it backs off
to twice the interval but never stops. The first good check resets it.

**If the browser dies,** the next pass relaunches it from the saved session.

**Configuration:**
```bash
KEEPALIVE_ENABLED=true            # Enable/disable (default: true)
KEEPALIVE_INTERVAL_MINUTES=20     # Interval in minutes (default: 20, range: 5-1440)
KEEPALIVE_MAX_FAILURES=3          # Uncertain checks before backing off (default: 3)
KEEPALIVE_PATH=/admin/content     # Page that needs a login
SSO_LOGIN_PATH=/cas               # Site path that starts sign-in
SSO_REFRESH_MINUTES=60            # Provider round trip (0 = only when needed)
```

**Check keepalive status:**
```bash
curl http://localhost:3000/session/keepalive/status
```

**Response:**
```json
{
  "success": true,
  "enabled": true,
  "running": true,
  "intervalMinutes": 20,
  "session": {
    "state": "authenticated",
    "step": "probe HTTP 200",
    "checkedAt": "2026-12-08T14:00:00.000Z",
    "lastAuthenticatedAt": "2026-12-08T14:00:00.000Z",
    "lastProviderRefreshAt": "2026-12-08T13:20:00.000Z",
    "error": null
  },
  "circuitBreaker": {
    "open": false,
    "consecutiveFailures": 0,
    "maxFailures": 3
  }
}
```

**Manual Keepalive (External):**

You can also manually refresh the session as an additional safety layer. The endpoint is **rate-limited to once per minute** to prevent abuse.

```bash
curl -X POST http://localhost:3000/session/keepalive
```

**Success Response (200 OK):**
```json
{
  "success": true,
  "message": "Session refreshed",
  "sessionExpiry": {
    "expiresDate": "2026-12-14T21:41:49.162Z",
    "hoursUntilExpiry": 9595
  },
  "circuitBreaker": {
    "open": false,
    "consecutiveFailures": 0,
    "maxFailures": 3
  }
}
```

**Not confirmed:** 409 when a person has to sign in (the provider showed a
sign-in, MFA or account-picker page), or 503 when the check was uncertain
(site unreachable or an unexpected answer; the saved session is kept). Both
include `session` with the state and step.

**Rate Limit Response (429 Too Many Requests):**
```json
{
  "success": false,
  "error": "Rate limit exceeded. Please wait 45 seconds before refreshing again.",
  "rateLimitInfo": {
    "minIntervalSeconds": 60,
    "secondsRemaining": 45,
    "lastRefreshTime": "2025-11-10T03:15:30.123Z"
  }
}
```

### One instance per site

Run one BSP instance per Drupal site: separate containers, ports and saved
sessions, all sharing one sign-in. Each site gets its own env file,
`.env.<site>`, ignored by git:

```bash
# .env.orfe
BASE_URL=https://orfe.princeton.edu
DEFAULT_LOGIN_URL=https://orfe.princeton.edu/cas?destination=/admin/content
EXTRA_HTTP_HEADERS={"x-wdsoit-bot-bypass":"true"}
BSP_API_PORT=3001
BSP_NOVNC_PORT=8081
BSP_VNC_PORT=5901
BSP_STORAGE_DIR=./storage/orfe
BSP_TMP_DIR=./tmp/orfe
```

```
node scripts/bsp-site.js up orfe          # start; load the saved session or sign in from shared cookies
node scripts/bsp-site.js login orfe       # first time only: log in via noVNC ...
node scripts/bsp-site.js save orfe        # ... then save
node scripts/bsp-site.js up kornhauser    # signs in from orfe's shared CAS login, no prompt
node scripts/bsp-site.js status           # session state of every site
node scripts/bsp-site.js call orfe GET /content?limit=5   # any API call, by site name
node scripts/bsp-site.js down kornhauser
```

These work the same in bash, zsh and Windows PowerShell. On macOS and Linux,
`scripts/bsp-site` is a shorthand for `node scripts/bsp-site.js`. `call`
prints the JSON reply and exits 1 on HTTP 400 or above. Pass a request body
as one JSON argument, or with `--body-file <file>` to avoid quoting it in
PowerShell. Put `--dry-run` before any command to see what it would do.

Each instance runs as its own Compose project (`bsp-<site>`). When an
instance saves its session, it copies the identity provider's cookies (and
nothing else) to `./storage/shared/sso-cookies.json`. Those are the CAS
ticket-granting cookie, Entra's stay-signed-in cookies and Duo's
trusted-browser cookies. `POST /login/sso` (`node scripts/bsp-site.js sso <site>`)
signs an instance in from that file without a prompt. It returns 409 when a
person has to log in first. The shared file gets into every site, so keep
`storage/` private. It is ignored by git.

`SSO_COOKIE_DOMAINS` decides which cookies count as the provider's. Entries
must match a cookie's domain exactly, or start with `*.` to match subdomains,
so a site's own session cookie (for example on `.orfe.princeton.edu`) is
never shared. For a site that signs in through Entra, set `SSO_LOGIN_PATH` to
its OpenID Connect login path.

To point an example script at one site, set `BSP_ENV_FILE`:

```bash
BSP_ENV_FILE=.env.orfe node examples/sync-redirects.js --map redirect-map.csv
```

### Native mode (no Docker)

A site can run without Docker. BSP then runs as a Node process on your
computer and drives the Chrome or Edge you already have installed. It uses
its own throwaway browser profile, never yours, and stays hidden except
while a person signs in.

Requirements: Node 26, Git, and Google Chrome (macOS, Linux) or Microsoft
Edge (Windows, built in). On Windows, `setup-windows.cmd` does all of this
(see [ChatGPT desktop app](#chatgpt-desktop-app-windows-and-macos)).
Otherwise, install the dependencies once, without Playwright's own browsers:

```
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci                    # bash, zsh
$env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD='1'; npm ci            # PowerShell
```

Add `BSP_RUNTIME=native` to the site's env file. It needs no VNC ports:

```bash
# .env.orfe
BASE_URL=https://orfe.princeton.edu
DEFAULT_LOGIN_URL=https://orfe.princeton.edu/cas?destination=/admin/content
EXTRA_HTTP_HEADERS={"x-wdsoit-bot-bypass":"true"}
BSP_RUNTIME=native
BSP_API_PORT=3001
BSP_STORAGE_DIR=./storage/orfe
# BSP_BROWSER_CHANNEL=msedge   # chrome or msedge; default msedge on Windows, chrome elsewhere
```

The commands are the same as above. Differences:

- `up` starts `server.js` in the background with the Node that ran it. The
  PID and log are `bsp.pid` and `bsp.log` in the site's storage folder.
  `down` stops that process and its browser, and never a process it did not
  start.
- `login` opens a browser window on your screen. Sign in there, then run
  `save`. The window closes and BSP carries on hidden with the session.
- The API listens on `127.0.0.1` only.
- Native and Docker sites share `storage/shared`, so a native site signs in
  from a Docker site's saved sign-in, and the other way round.

### Authentication Status

**Check authentication:**
```bash
curl http://localhost:3000/login/check
```

**Response:**
```json
{
  "authenticated": true,
  "adminAccess": true
}
```

---

## 📇 CSV Import & Export

Three scripts cover bulk data in and out. They share one idea: **column-to-field
decisions live in a mapping file, not in the script**, so the same tooling serves
any CSV shape and any content type.

| Script | Purpose |
|--------|---------|
| `examples/import-csv.js` | Create nodes from a CSV via a field mapping |
| `examples/export-csv.js` | Write site content out to a CSV |
| `examples/schedule-events.js` | Fill blank room/time columns reproducibly |

Ready-made starting points live in [`examples/templates/`](examples/templates/)
(CSV files) and `examples/mappings/` (field mappings).

---

### Field Mappings

A mapping says which CSV columns become which Drupal form fields:

```json
{
  "contentType": "ps_events",
  "fields": {
    "title":            { "template": "{First} {Last}", "required": true },
    "subtitle":         "{Talk Title|TBD}",
    "body":             "<p>Adviser: {Adviser|TBD}</p>",
    "event_audience":   "{Event Audience}",
    "event_start_date": { "template": "{Date}", "transform": "date" },
    "event_start_time": { "template": "{Start Time}", "transform": "time" },
    "all_day":          { "value": false }
  }
}
```

**Template syntax**

| Form | Meaning |
|------|---------|
| `{Column}` | Value of that CSV column |
| `{Column\|fallback}` | That value, or `fallback` when blank or missing |
| `{{` and `}}` | Literal braces |
| Any surrounding text | Kept as-is, so `<p>Adviser: {Adviser}</p>` works |

**Field options**

| Key | Meaning |
|-----|---------|
| `"template"` | Rendered from the row (a bare string is shorthand for this) |
| `"value"` | A literal - use for booleans and constants, never read from the CSV |
| `"transform"` | `date`, `time`, `number`, `boolean`, `trim`, `upper`, `lower` |
| `"required"` | Abort the run if it resolves empty |
| `"allowEmpty"` | Send the field even when blank (default: omit it) |

Column names are not fixed anywhere. A CSV of `Name,Room,When` just needs a
mapping that reads those columns - no script changes:

```json
{
  "contentType": "ps_events",
  "fields": {
    "title": { "template": "{Name}", "required": true },
    "event_audience": "{Room}",
    "event_start_date": { "template": "{When}", "transform": "date" }
  }
}
```

---

### Import

**Dry run by default** - it prints exactly what it would submit and creates
nothing until `--execute`.

```bash
# 1. See what would be created
node examples/import-csv.js --csv roster.csv \
  --map examples/mappings/ps-events-symposium.json --unpublished

# 2. Canary a single row
node examples/import-csv.js --csv roster.csv --map <spec> --unpublished --limit 1 --execute

# 3. Create the rest
node examples/import-csv.js --csv roster.csv --map <spec> --unpublished --skip 1 --execute \
  --report import-report.json
```

| Option | Description |
|--------|-------------|
| `--csv <path>` | CSV to import (required) |
| `--map <path>` | Mapping JSON |
| `--type <name>` | Content type, overriding the mapping's `contentType` |
| `--set <f=tmpl>` | Add or override one mapped field, repeatable |
| `--execute` | Create the nodes (default is a dry run) |
| `--unpublished` / `--published` | Force the published state |
| `--limit <n>` | Only the first n rows (canary) |
| `--skip <n>` | Skip the first n rows (resume a partial run) |
| `--delay <ms>` | Delay between creations (default: 2000) |
| `--report <path>` | Write a JSON report |
| `--api <url>` | API base URL |

`--set` is for one-off tweaks without editing the mapping file:

```bash
node examples/import-csv.js --csv roster.csv --map <spec> \
  --set 'subtitle={Talk Title|Untitled}' --set 'field_room={Room}'
```

**Safety behaviour**

- Every row's field map is built **before** the first node is created, so a
  malformed row aborts the run rather than leaving a half-imported roster.
- Missing CSV columns are reported up front, naming what the mapping needs and
  what the file actually has.
- A create whose fields were silently skipped counts as a **failure**, not a
  success.

---

### Export

Pages the admin listing into a CSV. Listing columns are free; node field values
cost one request per node.

```bash
# Everything
node examples/export-csv.js --out content.csv

# Published events only
node examples/export-csv.js --out events.csv --type Event --status Published

# Pull node fields in as named columns
node examples/export-csv.js --out roster.csv --type Event \
  --columns id,title,status \
  --field 'field_ps_events_subtitle[0][value]=Talk Title' \
  --field 'field_ps_events_date[0][value][date]=Date'
```

| Option | Description |
|--------|-------------|
| `--out <path>` | Where to write (default: stdout, so it pipes) |
| `--type <name>` | Only rows of this content type |
| `--status <name>` | Only rows with this status |
| `--columns <list>` | Listing columns (default: `id,title,type,status,author,updated,created`) |
| `--field <f=Col>` | Export a node form field as column `Col`, repeatable |
| `--limit <n>` | Stop after n matching rows |
| `--page-size <n>` | Rows per listing request (default: 50, max 100) |

Progress goes to stderr, so `--out` can be omitted and the CSV piped elsewhere.
A `Published` filter matches trailing status markers such as
`Published Restricted`, and never matches `Unpublished`.

**Round-tripping:** export writes the same shape import reads, so content can be
exported, edited in a spreadsheet, and imported back.

---

### Scheduling

`examples/schedule-events.js` fills blank room and time columns on a partially
complete roster.

```bash
node examples/schedule-events.js --csv roster.csv \
  --rooms-file rooms.txt --date 2027-04-30 --seed 20270430 \
  --start '9:00 AM' --slot 15 --break '10:15 AM' --break-minutes 30
```

| Option | Description |
|--------|-------------|
| `--csv <path>` | CSV to read (required) |
| `--out <path>` | Where to write (default: overwrite `--csv`) |
| `--date <date>` | Value for the Date column (required) |
| `--rooms <list>` | Comma-separated room names |
| `--rooms-file <path>` | One room name per line (for names containing commas) |
| `--seed <n>` | PRNG seed (required) |
| `--start <time>` | First slot start (default: 9:00 AM) |
| `--slot <minutes>` | Slot length (default: 15) |
| `--break <time>` | Start of a window no slot may occupy |
| `--break-minutes <n>` | Break length (default: 30) |
| `--room-column <name>` | Column to write the room into (default: Event Audience) |
| `--dry-run` | Print the schedule without writing |

**What the assignment guarantees**

- **Reproducible.** A seeded mulberry32 PRNG drives the shuffle, so the same
  inputs always produce the same schedule. Re-running never reshuffles everyone.
- **Evenly loaded.** Positions advance across all rooms before moving to the next
  time slot, so room counts differ by at most one.
- **No gaps.** Each room's talks form a contiguous run from the first slot.
- **No double-booking.** Every (room, time) position is used at most once.
- **Break respected.** No slot starts inside or runs across the break window.

Omit `--rooms` to reuse the distinct room values already in the CSV, which makes
re-scheduling an existing roster a one-liner.

---

## 📦 Batch Processing

### Pagination

All `/content` responses include comprehensive pagination metadata:
- `currentPage`, `hasNextPage`, `hasPrevPage` - Navigation flags
- `totalPages` - Total pages available (enables batch processing)
- `totalItems` - Total items across all pages
- `currentPageRange` - Text description (e.g., "1-50")

### Batch Processing Examples

**JavaScript Example:**
```bash
npm install
node examples/batch-processor.js
```

**Python Example:**
```bash
conda env create -f environment.yml
conda activate drupal-ui-automation-examples
python3 examples/batch-processor.py
```

Both examples demonstrate:
- Automatic page calculation
- Concurrent/sequential fetching
- Progress tracking
- Result aggregation

---

## 🧪 Testing

### Run Tests

```bash
# All tests in container (REQUIRED for integration tests)
npm run test:container

# Integration tests only
npm run test:integration:container

# Unit tests (host system)
npm test
```

### Test Architecture

**Containerized Testing**: Integration tests run in Docker for consistent environment

**Test Isolation**: Each test starts with clean browser state via cleanup endpoint

**Test Types**:
- **Unit Tests**: Component testing with mocks
- **Integration Tests**: Full browser environment with real Playwright

**Mock API**: Comprehensive mock available for unit testing:

```javascript
const MockApiResponder = require('./tests/mock-api-responder');

const mockApi = new MockApiResponder({ simulateDelays: false });
await mockApi.request('POST', '/login/interactive');
```

---

## 🔧 Configuration

### Environment Variables (.env)

`example.env` is the template and documents every setting. Copy it with
`cp example.env .env`. `DISPLAY`, `NODE_ENV` and `NOVNC_URL` are set by
`docker-compose.yml`, so they do not go in `.env`.

```bash
# Base URL of the Drupal site (REQUIRED, must be http(s))
BASE_URL=https://your-site.princeton.edu

# Login page, if it is not at BASE_URL (optional)
# DEFAULT_LOGIN_URL=https://your-site.princeton.edu/user/login

# Debug logging (set to 'true' to enable detailed logging)
# DEBUG_LOGGING=true

# Extra HTTP headers sent with every browser request (JSON object)
# EXTRA_HTTP_HEADERS={"x-wdsoit-bot-bypass":"true"}

# Host ports published by docker-compose (container is always 3000/8080/5900)
# BSP_API_PORT=3000
# BSP_NOVNC_PORT=8080
# BSP_VNC_PORT=5900
```

### Host Ports

The container always listens on **3000** (API), **8080** (noVNC) and **5900**
(VNC) internally. Only the *host* side is configurable, which matters because
those defaults are heavily contended - and on macOS, AirPlay Receiver
permanently holds **5000** and **7000**.

```bash
# .env
BSP_API_PORT=3080
BSP_NOVNC_PORT=8090
BSP_VNC_PORT=5901
```

```bash
docker-compose up -d
curl http://localhost:3080/health
open http://localhost:8090/vnc.html
```

The example scripts read `.env` themselves, so they follow `BSP_API_PORT`
without any flags. Precedence, highest first:

1. `--api http://host:port` on the command line
2. `API_BASE` exported in the shell
3. `BSP_API_PORT` exported in the shell
4. `BSP_API_PORT` in `.env`
5. `http://localhost:3000`

To check what already owns a port on macOS:

```bash
lsof -nP -iTCP:3000 -sTCP:LISTEN
```

### Extra HTTP Headers (WAF / bot-detection bypass)

Sites behind Cloudflare or a similar bot filter often block headless-style
traffic before it ever reaches Drupal. `EXTRA_HTTP_HEADERS` takes a JSON object
of header name/value pairs that are attached to **every** request the browser
context makes - page loads, form posts, and assets alike.

```bash
# .env
EXTRA_HTTP_HEADERS={"x-wdsoit-bot-bypass":"true"}
```

Notes:
- Applies to both the interactive login context and the restored session context.
- Invalid JSON is ignored with a warning rather than crashing the browser launch.
- Only header *names* are logged; values may be secrets and are never printed.
- Princeton `*.princeton.edu` sites accept `x-wdsoit-bot-bypass` (any value) to
  bypass Cloudflare bot detection.

### Docker Services

- `drupal-ui-automation`: Main application server + browser automation
- `test`: Isolated testing environment (via `--profile test`)

---

## 🏛️ Architecture

### Browser Launch

```
Server Start → No Browser Processes
↓
API Call (/login/interactive) → Browser Launches
↓
Manual Navigation → Session Capture → Programmatic Reuse
```

**Key principles:**
- **Lazy Loading**: Browsers launch only when requested, not on server startup
- **Resource Efficiency**: No idle browser processes
- **Clean State**: Each session starts fresh
- **Manual Navigation**: Respects automation detection
- **Scalability**: Multiple concurrent sessions possible

### Containerization

- **Xvfb Display**: Virtual framebuffer provides headless display (`:99`)
- **VNC Stack**: x11vnc + websockify + noVNC for web-based browser access
- **Process Management**: supervisord orchestrates all services
- **Volume Mounts**: Persistent storage for browser contexts and artifacts

### Schema System

Content type schemas define field extraction and updates. Schemas live in `schemas/` directory.

**Example schema** (`schemas/article.json`):
```json
{
  "contentType": "article",
  "fields": {
    "title": {
      "selector": "[name=\"title[0][value]\"]",
      "type": "text",
      "required": true
    },
    "body": {
      "selector": "[name=\"body[0][value]\"]",
      "type": "textarea"
    },
    "status": {
      "selector": "[name=\"status[value]\"]",
      "type": "checkbox"
    }
  }
}
```

Schemas are automatically loaded based on content type machine name, from
`schemas/<contentType>.json` only.

**Site-specific schemas (`schemas/sites`).** This is a git submodule
(`pu-orfe/bsp-site-schemas`) laid out as `<hostname>/<contentType>.json`.
The node loader does not read it today, so the generic schemas above are what
runs against every site for nodes. Media uploads are the exception: they read
`schemas/sites/<host>/<mediaType>.json` (see [File Uploads](#-file-uploads-media)). Reconcile the two before adding a site-first
lookup, or it will change live behaviour. In `ps_events`, for example, the
site schemas type `event_audience` as a plain `select` (generic:
`hidden_select`) and the start/end times as `text` (generic: `time`).
`examples/mappings/ps-events-symposium.json` writes all of these fields.
The submodule's README lists the differences.

**Changing a site schema.** The files live in their own repo, so a change
takes two steps:

1. Commit to `pu-orfe/bsp-site-schemas` and open a PR there. Its CI checks
   that each file is valid JSON, that `contentType` and `site` match the
   path, and that every field type is one BSP handles.
2. After it merges, move BSP's pointer to the new commit and open a BSP PR:

```bash
git submodule update --remote schemas/sites
git add schemas/sites
git commit -m "Bump schemas/sites"
```

You can make step 1 inside `schemas/sites` itself. It is a normal clone of
the schemas repo, so branch, commit and push from there.

---

## 🔍 Troubleshooting

### Browser Not Visible

```bash
# Check browser processes
docker-compose exec drupal-ui-automation ps aux | grep chrome

# Trigger browser launch
curl -X POST http://localhost:3000/login/interactive

# Access via VNC
open http://localhost:8080/vnc.html
```

### Tests Failing

```bash
# Run with verbose output
npm run test:container

# Check container logs
docker-compose logs drupal-ui-automation
```

### VNC Connection Issues

```bash
# Verify VNC services
docker-compose exec drupal-ui-automation ps aux | grep -E "(x11vnc|websockify)"

# Check port accessibility
curl -I http://localhost:8080
```

### Session Expired

```bash
# Re-authenticate
curl -X POST http://localhost:3000/login/interactive
# Complete login via VNC
curl -X POST http://localhost:3000/login/save
```

---

## ♻️ Fresh Machine / Restore

Everything needed to *build and run* BSP is in git. These things are not,
so plan to recreate them after wiping a machine or setting up a new one:

| Not in git | How to get it back |
|------------|--------------------|
| GitHub **SSH** key with access to `pu-shd/bsp` and `pu-orfe/bsp-site-schemas` | Generate a key and add it to your GitHub account; `gh auth login` if you use `gh` |
| Docker, Node 26 (`nvm install`), Conda | Install per [Prerequisites](#prerequisites) |
| `.env` (your `BASE_URL`, `EXTRA_HTTP_HEADERS`, ports) | `cp example.env .env` and re-enter your values. Keep a copy of them outside the repo, e.g. in a password manager |
| `storage/storageState.json` (logged-in Drupal session) | Log in again through VNC; see [Authenticate](#3-authenticate) |
| Your working CSVs, and `*-report.json` run reports | Only what you committed or backed up elsewhere. Report files are gitignored |

Restore steps:

```bash
git clone --recurse-submodules git@github.com:pu-shd/bsp.git
cd bsp
# Already cloned without the submodule? Fetch it now:
git submodule update --init

cp example.env .env          # then edit BASE_URL and the rest
docker-compose up -d
curl http://localhost:3000/health

# Log in again and save the session
curl -X POST http://localhost:3000/login/interactive
open http://localhost:8080/vnc.html
curl -X POST http://localhost:3000/login/save
```

If you use the Python examples, also run `conda env create -f environment.yml`.

---

## 📁 Project Structure

```
├── server.js                      # Express API server
├── src/
│   ├── playwrightManager.js       # Browser lifecycle, content & layout automation
│   ├── apiClient.js               # Shared HTTP client + .env loading for scripts
│   ├── csv.js                     # RFC 4180 CSV parse/format
│   ├── fieldMapping.js            # Declarative CSV column -> Drupal field mapping
│   ├── schedule.js                # Seeded room/time-slot assignment
│   ├── titles.js                  # Document titles from content (pptx, docx, pdf, html)
│   ├── unzip.js                   # Minimal ZIP reader for pptx/docx parts
│   ├── upload.js                  # Media upload rules and site schema lookup
│   ├── zip.js                     # Dependency-free ZIP writer
│   └── validation.js              # Request validation
├── examples/
│   ├── import-csv.js              # CSV -> nodes, driven by a field mapping
│   ├── export-csv.js              # Site content -> CSV
│   ├── schedule-events.js         # Fill blank room/time columns
│   ├── unpublish-events.js        # Bulk unpublish by type and status
│   ├── upload-documents.js        # Bulk file upload as media, with URL report
│   ├── update-layout-blocks.js    # Bulk Layout Builder block edits
│   ├── create-content.js          # Single-node creation workflow
│   ├── update-content.js          # Single-node update workflow
│   ├── update-symposium.js        # Update existing nodes from a CSV
│   ├── batch-processor.js / .py   # Pagination and aggregation examples
│   ├── mappings/                  # Field mapping specs
│   └── templates/                 # Starter CSV files (see its README)
├── plugins/bsp/                   # Plugin: skills/bsp is the Agent Skill (linked from .claude/skills and .agents/skills)
├── .claude-plugin/                # Claude Code marketplace entry for plugins/bsp
├── .agents/plugins/               # ChatGPT/Codex marketplace entry for plugins/bsp
├── scripts/
│   ├── bsp-site.js                # One BSP instance per site (bsp-site: bash shorthand)
│   ├── install-chatgpt-plugin.js  # List the plugin in the ChatGPT desktop app
│   └── package-skill.js           # Validate the skill (--check)
├── schemas/                       # Content type field schemas
│   └── sites/                     # Site-specific schemas (submodule; media uploads only)
├── tests/
│   ├── integration/               # API integration tests
│   ├── unit/                      # Unit tests
│   └── mock-api-responder.js      # Mock API for testing
├── storage/                       # Persistent browser contexts
├── environment.yml                # Conda environment for Python
├── Dockerfile                     # Multi-stage container build
├── docker-compose.yml             # Development orchestration
├── supervisord.conf               # Process management
├── example.env                    # Configuration template (copy to .env)
└── .env                           # Your local configuration (gitignored)
```

---

## 💻 Development

### Local Development

```bash
npm install
npm run dev
```

### Container Development

```bash
docker-compose up --build
```

### Adding New Content Type Support

1. Create schema file in `schemas/` directory (e.g., `schemas/custom_type.json`)
2. Define field selectors and types
3. Schema is automatically loaded for read/update operations

Generic schemas go in `schemas/`. A node schema in `schemas/sites` is
not loaded yet, so do not add one there expecting BSP to use it. Media upload
schemas are the exception; see [File Uploads](#-file-uploads-media).

---

## 📚 Additional Resources

- **VNC Interface**: http://localhost:8080/vnc.html
- **API Server**: http://localhost:3000
- **Health Check**: http://localhost:3000/health

---

**Built with**: Node.js, Express, Playwright, Docker, Xvfb, VNC

**Purpose**: Interactive Drupal UI automation with session capture for programmatic workflows.
