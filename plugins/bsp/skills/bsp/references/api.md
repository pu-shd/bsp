# BSP REST API

Base URL: `http://localhost:<BSP_API_PORT>` from the site's env file (3000
when there is only `.env`). The easiest way to call it on any system is
`node scripts/bsp-site.js call <site> <METHOD> <path> [<json> | --body-file <file>]`,
which finds the port for you. The examples below use it. Requests go to one browser in order, so send them
one at a time. Errors come back as `{"success": false, "error": "..."}`, and
a form the site rejects returns HTTP 422 with Drupal's message.

## Contents

- Endpoints
- Content
- Media
- Redirects
- Layout Builder

## Endpoints

| Endpoint | Method | Purpose |
|----------|--------|---------|
| `/health` | GET | Service health |
| `/playwright/ready` | GET | Browser readiness |
| `/login/interactive` | POST | Launch the browser for a person to sign in |
| `/login/navigate` | POST | Go to `DEFAULT_LOGIN_URL` |
| `/login/check` | GET | `{authenticated, adminAccess}` |
| `/login/save` | POST | Save the session |
| `/login/load` | POST | Load the saved session and start the keepalive |
| `/login/sso` | POST | Sign in from shared SSO cookies (200, or 409 needs-login, or 503 uncertain) |
| `/session/keepalive/status` | GET | Keepalive and session state |
| `/session/keepalive` | POST | Run one keepalive pass now (once a minute at most) |
| `/content/types` | GET | Content types on the site |
| `/content/form-options/:contentType` | GET | Options of each select field on the add form |
| `/content` | GET | Admin content listing (`?page=`, `?limit=`, `?type=`) |
| `/content/detail/:nodeId` | GET | All form fields of one node |
| `/content` | POST | Create a node |
| `/content/:nodeId` | PUT | Update a node |
| `/media/:mediaType` | POST | Upload one file as new media (raw body) |
| `/redirects?source=` | GET | Redirects for an old URL or path |
| `/redirects` | PUT | Create or repoint a redirect |
| `/layout/:nodeId/blocks` | GET | Blocks in a node's layout (`?fields=true` adds field names) |
| `/layout/:nodeId/block/:delta/:region/:uuid` | GET / PUT | Read or stage a block's configuration (`?save=true` saves too) |
| `/layout/:nodeId/save` | POST | Save staged layout changes |
| `/layout/:nodeId/discard` | POST | Drop staged layout changes |
| `/debug/screenshot` | GET | PNG of the current page |
| `/debug/page` | GET | Current URL and title |

## Content

Create. BSP checks that the type exists and that the schema's required
fields are present:

```bash
node scripts/bsp-site.js call orfe POST /content --body-file new-event.json
# new-event.json: {"contentType": "ps_events", "fields": {"title": "Talk", "status": false}}
```

Field keys are the schema's field names (see `schemas.md`). Without a schema,
BSP matches fields by name and id on a best-effort basis.

Update. Keys are raw Drupal form names, as `GET /content/detail/:nodeId`
returns them:

```bash
node scripts/bsp-site.js call orfe PUT /content/123 --body-file changes.json
# changes.json: {"title": "New title", "body[0][value]": "<p>Text</p>", "status[value]": "1"}
```

The response lists `updatedFields` and `skippedFields`. A field you asked for
that shows up in `skippedFields` was not changed. Treat that as a failure.

## Media

Media takes a raw file body, which `call` doesn't send. For one file, put it
in a folder of its own and use `examples/upload-documents.js` (see
`bulk-jobs.md`), which works on every system. On macOS and Linux, `curl` also
works:

```bash
curl -X POST -H "Content-Type: application/octet-stream" --data-binary @report.pdf \
  "http://localhost:3001/media/document?filename=report.pdf&name=Annual%20Report&published=false"
```

- `filename` must be a bare file name.
- The body limit is 50 MB. The site's own cap, from the site schema, is
  usually lower.
- The response has `mediaId`, `fileUrl` and `mediaUrl`.

## Redirects

```bash
node scripts/bsp-site.js call orfe GET "/redirects?source=/~user/old.pdf"
node scripts/bsp-site.js call orfe PUT /redirects --body-file redirect.json
# redirect.json: {"source": "/~user/old.pdf", "destination": "https://new.example.edu/files/old.pdf"}
```

| Field | Notes |
|-------|-------|
| `source` | Old URL or path on the `BASE_URL` site. Query strings are not supported |
| `destination` | Absolute http(s) URL, or a site path starting with `/` |
| `statusCode` | 300 to 305 or 307 (default 301) |
| `enabled` | Default `true` |
| `keep` | Destination prefixes: an existing redirect already pointing under one is left alone |

`action` is `created`, `updated`, `unchanged` or `kept`, with `id` and
`previousDestination`. `possiblySaved: true` means check the site before you
retry.

How Drupal's Redirect module matches paths, which BSP follows:

- Letter case is ignored, and so is a trailing slash on the request.
- A literal `+` in a request path is read as a space. `%2B` is a real plus.
- BSP stores the source percent-decoded, with no leading or trailing slash.

So `/%7Euser/a%20b.pdf`, `/~user/a+b.pdf` and `/~User/A B.pdf/` are one
redirect.

## Layout Builder

Block edits go to Layout Builder's tempstore and do not change the live page
until `POST /layout/:nodeId/save`. Stage every edit, then save once, or
discard. Block field names are raw form names such as `settings[label]`. Block
forms are plugin-defined, so no schema covers them.
