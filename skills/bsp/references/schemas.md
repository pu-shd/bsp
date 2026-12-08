# Schemas

A schema tells BSP which form inputs make up a content type: each field's CSS
selector, widget type, whether it is required, and its label. There are two
sets of schemas, and they are used differently.

| Location | Scope | Used by |
|----------|-------|---------|
| `schemas/<contentType>.json` | Generic, every site | `POST /content` and `PUT /content/:id` for nodes |
| `schemas/sites/<hostname>/<type>.json` | One site | Media uploads (`POST /media/:type`, `upload-documents.js`). Node schemas here are reference only for now |

`schemas/sites` is a git submodule of the private repo
`pu-orfe/bsp-site-schemas`. Fetch it with `git submodule update --init`.

## Format

```json
{
  "contentType": "ps_events",
  "site": "symposium.orfe.princeton.edu",
  "description": "Events on the symposium site",
  "fields": {
    "title": { "selector": "[name=\"title[0][value]\"]", "type": "text", "required": true, "label": "Title" },
    "event_audience": { "selector": "[name=\"field_ps_events_audience\"]", "type": "select", "label": "Room" }
  }
}
```

- `contentType` is the Drupal machine name and must equal the file name.
- `site` must equal the directory name. Generic schemas have no `site`.
- `type` is one of the types BSP fills: `text`, `textarea`, `checkbox`,
  `checkboxes`, `select`, `hidden_select`, `date`, `time` or `file`.
- `entityType` is `node` (the default) or `media`. Media schemas also need
  `addPath` (`media/add/<type>`) and `upload`:
  `{ "maxBytes": <site cap>, "allowedExtensions": ["pdf", "zip"], "zipFallback": true }`.
  `zipFallback` requires `zip` in the list.
- `rrule` (recurring-event selectors) is reference only.

Without a schema, BSP finds node fields by name and id on a best-effort basis,
and media uploads use the first file input on the form.

## Known differences: generic and site `ps_events`

Reconcile these before BSP reads site schemas for nodes. Otherwise live
behaviour will change.

- `event_audience`: site schemas use `select` with a site option list. The
  generic schema uses `hidden_select`.
- Start and end times: site schemas use `text` with an `HH:MM AM/PM`
  placeholder. The generic schema uses `time`.
- `event_end_date` is required in the site schemas and optional in the
  generic one.

## Checking a schema against the live form

Forms change when site builders add or rename fields. To check a schema:

1. Make sure the site's instance is `authenticated`.
2. Read the live form. `GET /content/detail/<nid>` on any existing node of
   the type returns every form field name and value.
   `GET /content/form-options/<type>` returns the options of each select on
   the add form.
3. For each schema field, check that its selector's `name` appears on the
   form, and that `select` options match the live list.
4. Look for required fields the schema lacks. BSP's detail output does not
   flag them. Open `node/add/<type>` in noVNC, where required fields carry a
   red asterisk, or read Drupal's error from an unpublished canary create.
5. Report missing, renamed and extra fields. Do not edit the schema silently.

## Changing a site schema

Site schemas live in their own repo, so a change takes two steps:

1. In `schemas/sites` (a normal clone), branch, edit and run `node --test`.
   The test checks JSON validity, that `contentType` and `site` match the
   path, and the field types. Push and open a PR on `pu-orfe/bsp-site-schemas`.
2. After it merges, move BSP's pointer and open a BSP PR:

```bash
git submodule update --remote schemas/sites
git add schemas/sites
git commit -m "Bump schemas/sites"
```

To add a site, create `<hostname>/` with one file per content type. Name each
file for the type's machine name.
