---
name: bsp
description: Operate BSP (Build Sites Programmatically), a Dockerised Playwright service that drives Drupal admin forms over a local REST API. Use when creating, updating, exporting or bulk-importing Drupal content, uploading files as media, managing URL redirects, editing Layout Builder blocks, running one BSP instance per site with a shared CAS or Entra sign-in, or reading and checking BSP site schemas (bsp-site-schemas).
license: MIT
compatibility: Needs a clone of the BSP repo, Docker with docker-compose, Node 26, and network access to the Drupal site and the local BSP API (localhost). A person must sign in once through noVNC.
metadata:
  short-description: Drive Drupal sites through BSP's API and site schemas
  repository: https://github.com/pu-shd/bsp
---

# BSP: Build Sites Programmatically

BSP runs a real Chromium session in a container, signed in as a Drupal editor,
and exposes the admin UI as a REST API on `http://localhost:<BSP_API_PORT>`.
Scripts in `examples/` batch that API with dry runs, canaries and resumable
reports. Everything goes through the site's own forms, so Drupal validation,
permissions and revisions apply as if a person had clicked.

## Rules that always apply

1. **Never type, store or ask for passwords or MFA codes.** A person signs in
   through noVNC. BSP only reuses saved cookies. If a page asks for
   credentials, stop and tell the user to sign in (see
   `references/sites-and-sessions.md`).
2. **Dry run, then canary, then the rest.** Every bulk script is a dry run
   until `--execute`. Run it without `--execute` and review the plan. Then run
   `--execute --limit 1` and check that item on the live site. Only then run
   the rest with the script's resume option (`--resume`, or `--skip <n>` for
   `import-csv.js`).
3. **One instance per site.** Each Drupal site has its own env file
   (`.env.<site>`), ports and saved session. Point a script at a site with
   `BSP_ENV_FILE=.env.<site>`. Confirm `BASE_URL` before you change anything.
4. **Keep secrets out of git and chat.** `.env*`, `storage/` (saved sessions
   and the shared SSO cookies) and run reports are gitignored. Do not print
   cookie values or paste them into messages.
5. **Read the report.** Bulk scripts write a CSV or JSON report after every
   item and exit non-zero on any failure. `unverified` means Save was sent but
   the result was not read, so check the site before you retry that item.

## First steps in a session

```bash
cd bsp                                   # the BSP clone
scripts/bsp-site list                    # configured sites (.env.<site>)
scripts/bsp-site status                  # session state of each running site
curl -s http://localhost:3001/health     # API port comes from the site's env file
curl -s http://localhost:3001/session/keepalive/status
```

`session.state` is one of:

- `authenticated`: ready to work.
- `needs-login`: a person must sign in. Run `scripts/bsp-site login <site>`,
  have them use the printed noVNC URL, then run `scripts/bsp-site save <site>`.
- `uncertain`: the site was unreachable or answered unexpectedly. Retry
  before you assume the session is gone.

If `curl` exits with code 7, or Docker says `permission denied` on its
socket, your sandbox may be blocking local network access, even though BSP is
running. Ask the user to approve the command or allow network access for the
sandbox. Do not restart BSP or conclude that it is down.

If no instance is running, `scripts/bsp-site up <site>` starts one. It loads
the saved session, or signs in from another site's shared CAS or Entra
cookies without a prompt.

## Choosing the tool

| Task | Use | Reference |
|------|-----|-----------|
| Start, stop, sign in or check a site instance | `scripts/bsp-site` | `references/sites-and-sessions.md` |
| One content item: read, create, update | `GET/POST/PUT /content` | `references/api.md` |
| Many nodes from a CSV | `examples/import-csv.js` and a field mapping | `references/bulk-jobs.md` |
| Site content out to a CSV | `examples/export-csv.js` | `references/bulk-jobs.md` |
| Unpublish events in bulk | `examples/unpublish-events.js` | `references/bulk-jobs.md` |
| Upload a folder of files as media | `examples/upload-documents.js` | `references/bulk-jobs.md` |
| Old URLs to new URLs | `PUT /redirects` or `examples/sync-redirects.js` | `references/bulk-jobs.md` |
| Layout Builder block text | `/layout/...` or `examples/update-layout-blocks.js` | `references/api.md` |
| What fields a content type has, and their selectors | schemas | `references/schemas.md` |

Read the matching reference file before you run anything against a live site.

## Habits that prevent damage

- Before a bulk run, list what exists (`GET /content`, `GET /redirects?source=`)
  so you update instead of creating duplicates.
- Create content unpublished (`--unpublished`) unless the user asks otherwise.
- Keep the report file for each run next to its input. `--resume` reads it to
  skip finished items.
- Space requests out (the scripts default to 1 to 2 seconds) and run one batch
  at a time per site instance. One browser serves all calls in order.
- After a change, verify it on the public site, not only in BSP's response.
  CDNs may serve a cached 404 for up to an hour after a redirect is created.
- If something fails, take a screenshot (`GET /debug/screenshot`) and read
  Drupal's message in the `error` field before you retry.

## Reporting back

Tell the user:

- which site (`BASE_URL`) was changed;
- the counts from the report (created, updated, unchanged, skipped, failed);
- the report path;
- anything that needs a person, such as `needs-login`, `unverified` rows, or
  verification failures.
