# Sites, instances and sign-in

## Contents

- Setup from a fresh checkout
- One instance per site
- Native mode (no Docker)
- `scripts/bsp-site.js`
- Sign-in and keepalive
- Session states and what to do

## Setup from a fresh checkout

```bash
git clone --recurse-submodules git@github.com:pu-shd/bsp.git
cd bsp
git submodule update --init      # if cloned without --recurse-submodules
```

You need Node 26 and either Chrome or Edge (native mode) or Docker with
`docker-compose` (Docker Desktop on Windows and macOS), and an SSH key that can read `pu-shd/bsp` and
`pu-orfe/bsp-site-schemas` (the `schemas/sites` submodule). The repo does not
contain env files or saved sessions. Recreate them per site.

## One instance per site

Each Drupal site has its own env file, `.env.<site>`, ignored by git:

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

- Give every site its own three ports and its own storage and tmp folders.
- `EXTRA_HTTP_HEADERS` carries headers the site's WAF or bot filter needs.
  Without the right header, Cloudflare may answer with a challenge page
  instead of the Drupal form.
- Site names match `^[a-z0-9][a-z0-9-]*$`.
- `example.env` documents every setting. BSP fails at startup when a required
  setting is missing or a value is invalid.

The example scripts read the env file named by `BSP_ENV_FILE` (default
`.env`) to find the API port and site:

```
BSP_ENV_FILE=.env.orfe node examples/sync-redirects.js --map redirect-map.csv      # bash, zsh
$env:BSP_ENV_FILE='.env.orfe'; node examples/sync-redirects.js --map redirect-map.csv   # PowerShell
```

## Native mode (no Docker)

With `BSP_RUNTIME=native` in `.env.<site>`, BSP runs as a Node process that
drives the installed Chrome or Edge (`BSP_BROWSER_CHANNEL`: `chrome` or
`msedge`; default `msedge` on Windows, `chrome` elsewhere) with a throwaway
profile. The site needs `BASE_URL`, `BSP_API_PORT` and `BSP_STORAGE_DIR`, no
VNC ports. Install dependencies once with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1`
set, then `npm ci`. On Windows, `setup-windows.cmd` does that and, if needed,
puts a portable Node in `node\`. Then run `scripts\bsp-site.cmd`.

- `up` starts `server.js` in the background. `bsp.pid` and `bsp.log` are in
  the site's storage folder. If `up` says the site stopped while starting, the
  end of the log it prints says why.
- `login` opens a visible browser window on the user's screen. They sign in
  there, then you run `save`; the window closes and BSP continues hidden.
- `down` stops only the process that `up` started.
- The API listens on `127.0.0.1` only.

## `scripts/bsp-site.js`

Run it as `node scripts/bsp-site.js <command>` in bash, zsh or PowerShell.
On macOS and Linux, `scripts/bsp-site <command>` does the same.

| Command | What it does |
|---------|--------------|
| `list` | Sites that have an `.env.<site>` file, with their ports and session state |
| `up <site>` | Start the instance (the `bsp-<site>` Compose project, or a native process), wait for health, load the saved session, else sign in from the shared SSO cookies |
| `login <site>` | Open the browser at the login page; prints the noVNC URL, or for a native site points at the window it opened |
| `save <site>` | Save the signed-in session (after `login`) |
| `sso <site>` | Sign in from the shared SSO cookies (`POST /login/sso`) |
| `status [site]` | Session state of one site or every site |
| `down <site>` | Stop and remove the instance; the saved session in its storage folder stays |
| `call <site> <METHOD> <path> [<json> \| --body-file <file>]` | Send one API request and print the reply; exits 1 on HTTP 400 or above |

Put `--dry-run` before the command (`node scripts/bsp-site.js --dry-run up orfe`)
to print the commands and API calls without running them. Rerunning `up`
on a running site is safe.

## Sign-in and keepalive

- **First sign-in is manual.** Run `node scripts/bsp-site.js login <site>`. Give the
  user the noVNC URL (`http://localhost:<BSP_NOVNC_PORT>/vnc.html`), or for a
  native site tell them to use the browser window that opened. They
  complete CAS or Entra and Duo there. Then run `node scripts/bsp-site.js save <site>`.
- **Other sites follow without a prompt.** Saving copies only the identity
  provider's cookies (CAS ticket-granting cookie, Entra stay-signed-in, Duo
  trusted browser) to `storage/shared/sso-cookies.json`. `up` or `sso` on
  another site uses them to sign in. Sites that share the provider never
  share their own Drupal session cookies.
- **The keepalive runs inside each instance.** Every 20 minutes (with
  ±20% jitter) it requests `KEEPALIVE_PATH` with the browser's cookies, without
  reloading the working page. When logged out, it signs in again silently on a
  separate page. Every `SSO_REFRESH_MINUTES` (default 60) it refreshes the
  provider login. It saves after every confirmed pass.
- **BSP never answers credential or MFA prompts.** It clicks only a positively
  identified "Stay signed in?" or Duo "trust this browser" prompt. At a
  sign-in, MFA or account-picker page, it leaves that page at `about:blank`
  and reports `needs-login`.
- For a site that signs in through Entra, set `SSO_LOGIN_PATH` to its OpenID
  Connect login path. Entra sign-in is interactive in the browser. Device-code
  sign-in is not supported.

## Session states and what to do

`GET /session/keepalive/status` returns `session.state` and `session.step`.

| State | Meaning | Action |
|-------|---------|--------|
| `authenticated` | Probe got HTTP 200 on `KEEPALIVE_PATH` | Work |
| `needs-login` | Redirected to the provider or login page, or 401/403, and silent sign-in hit a prompt | Ask the user to sign in via `login` and `save`, or sign in on another site and run `sso <site>` |
| `uncertain` | Network error, 5xx or an unexpected answer | Wait and check again; the saved session is kept. After `KEEPALIVE_MAX_FAILURES` the interval doubles, but checks never stop |

`POST /session/keepalive` runs one pass now (rate-limited to once a minute).
It returns 200 when confirmed, 409 for `needs-login` and 503 for `uncertain`.
`GET /login/check` returns `{authenticated, adminAccess}`.

`storage/` holds live sessions. Keep it private and never commit it, print
it or upload it.
