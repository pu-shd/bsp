# Design: BSP from ChatGPT on the web

Status: **proposal, not approved**. Nothing here is built yet.

## Goal

Most org users work in ChatGPT in the browser or the app's chat view. Those
surfaces can't reach a BSP running on someone's Mac, and they don't run local
skills. The goal is to let those users drive BSP from a ChatGPT chat, **with
every Drupal edit made as that person**, and with the same safety habits the
skill teaches: dry run, canary, resume, verify, and never handle passwords.

Out of scope: public listing in any marketplace or directory.

## What ChatGPT supports (checked 2026-12-08)

From OpenAI's help center ("Connecting custom MCP servers in ChatGPT") and the
plugin developer docs (developers.openai.com/plugins):

- **Reach.** ChatGPT connects to a remote MCP server over streamable HTTP at a
  public HTTPS URL. A private server can be reached through OpenAI's
  **Secure MCP Tunnel** "without exposing the server to the public internet".
  Custom connections work on the web only, not on mobile.
- **Plans.** Custom MCP connections with full (write) support exist for
  ChatGPT Business, Enterprise and Edu on the web.
- **Who.** In Enterprise and Edu, admins and owners create and test
  connections (RBAC can let members create them). Only admins and owners
  publish an app to the workspace. A published app appears in the workspace's
  approved apps list, stays inside the workspace, and can be limited to groups.
- **Auth.** OAuth 2.1 per the MCP authorization spec, with PKCE (S256). Static
  ("provided") clients are allowed, so an existing identity provider can act
  as the authorization server. The server must publish
  `/.well-known/oauth-protected-resource`. Client credentials and service
  accounts are not supported, so every call carries a real user's token.
  Microsoft Entra ID is not named in the docs. A spike must confirm it meets
  the requirements (`resource` parameter, S256, `offline_access`).
- **Writes.** Tools declare `readOnlyHint` and `destructiveHint`. ChatGPT
  "may ask for confirmation" for writes, and the docs say this doesn't replace
  the server's own confirmation.
- **Files.** A tool can receive a file the user uploaded (for example a CSV)
  via `_meta["openai/fileParams"]`. ChatGPT passes a temporary `download_url`.
- **Skills on the web.** Standalone skills aren't available there. Skills
  *bundled in a plugin* are available in Chat and Work on the web, desktop and
  mobile. So `skills/bsp` could travel with the MCP server as one workspace
  plugin.

## Proposed architecture

```
ChatGPT (web) ──HTTPS + OAuth──▶ BSP gateway (MCP server)
                                   │  validates the user's token
                                   │  maps user → their workers
                                   ▼
                     per-user, per-site BSP workers (today's image)
                     storage: that user's session only
                                   ▲
User's browser ──"Sign in" link──▶ noVNC for that worker, behind the same SSO
```

1. **Gateway (new, small).** An MCP server that exposes BSP's API as tools.
   It holds no Drupal session. For each call it checks the OAuth token,
   identifies the user, and forwards to that user's worker for the requested
   site. It rejects sites that aren't on the allowlist.
2. **Workers (existing BSP).** One container per (user, site), the same
   per-site design we use locally. Each is started on demand and stopped
   after it has been idle for a while. Saved sessions live on encrypted
   storage that only that user's workers can mount. The shared SSO cookie
   file is per user, never across users.
3. **Sign-in.** When a worker reports `needs-login`, the tool returns a link to
   that worker's noVNC page. That page sits behind the same organisational
   SSO and admits only the owning user. The person completes CAS/Entra and
   Duo there. Neither the gateway nor ChatGPT ever sees a password.
4. **Hosting.** Azure Container Apps (it fits Entra), with provider-native
   deploy, update and teardown scripts in zsh, as we do elsewhere. GCP Cloud
   Run is the alternative.

## Tools

Read-only (`readOnlyHint: true`): `session_status`, `list_content`,
`content_detail`, `content_types`, `find_redirects`, `layout_blocks`.

Writes follow a **plan, then apply** pattern. The server enforces it whatever
ChatGPT's own confirmation does:

- `plan_*` tools (`plan_import`, `plan_redirects`, `plan_upload`, `plan_update`)
  take inputs, including uploaded CSVs. Each one runs the dry run and returns
  the plan, its counts and a short-lived `plan_id`.
- `apply_plan(plan_id, limit)` (`destructiveHint: true`) applies the plan. The
  first apply is capped at one item, the canary. Later applies resume from the
  report. A plan expires, belongs to its user, and can't be applied to another
  site.
- Single-item writes (`update_content`, `save_redirect`) go through the same
  pattern, with a plan of one item.

Results include the report (as a downloadable file) and verification
outcomes, mirroring the CLI scripts.

## Security

- **Identity.** Edits run in the user's own Drupal session, so Drupal
  permissions and revision history stay accurate. Without a valid token, no
  call reaches a worker.
- **Isolation.** Each user has separate containers and storage. Tokens are
  never logged. Logs record the user, tool, site, plan id and outcome, never
  field values or cookies.
- **Prompt injection.** Content read from a site or an uploaded file can
  carry instructions. Only `apply_plan` changes anything, and only for a plan
  the same user produced. The canary cap and plan expiry limit the damage.
- **Egress.** Workers may reach only the allowlisted Drupal sites and the
  identity providers.
- **Approvals needed:** a data-classification review by the university's IT
  security office, and a ChatGPT workspace admin to create and publish the
  app.

## Phases

0. **Spike (one person, no hosting).** Put an MCP adapter in front of one
   local BSP instance. Connect it from ChatGPT web through Secure MCP Tunnel
   in a test workspace or developer mode. Prove the auth requirements with
   Entra, file params, write confirmations and the `needs-login` link. Stop
   and review.
1. **Pilot (hosted, a few users).** Gateway and on-demand workers on Azure
   for two or three sites, with deploy, update and teardown scripts and
   monitoring.
2. **Org rollout.** Workspace-published app limited to a group. Optionally
   bundle `skills/bsp` with it as a plugin, so web users get the skill's
   guidance.

## Decisions needed

1. **Workspace publishing.** Publishing to Princeton's ChatGPT workspace is
   private to the workspace, not a public marketplace. It is still an upload
   to OpenAI. Is that acceptable for phases 1 and 2? (The phase 0 tunnel
   needs only a connection, not a published app.)
2. **Hosting provider and owner.** Azure or GCP, and which team runs it.
3. **Who administers.** The ChatGPT workspace admin who would create and
   publish the app.
4. **Which sites and users** for the pilot.
5. **Bundle the skill** with the app (phase 2), or keep the skill in the repo
   only.
