# Bulk jobs (examples/)

Every script here is a **dry run until `--execute`**. Each one takes
`--api <url>`, or reads the port from the env file named by `BSP_ENV_FILE`.
Each one exits non-zero when any item failed. Run them from the BSP repo
root with Node 26.

The pattern for every job:

Set the site first: `export BSP_ENV_FILE=.env.<site>` in bash or zsh,
`$env:BSP_ENV_FILE='.env.<site>'` in PowerShell. Then:

```
node examples/<script>.js <inputs>                       # 1. plan; review it
node examples/<script>.js <inputs> --execute --limit 1   # 2. canary; check the site
node examples/<script>.js <inputs> --execute --resume    # 3. the rest
```

The resume option differs by script:

- `upload-documents.js` and `sync-redirects.js` take `--resume`, which reads
  their report.
- `import-csv.js` takes `--skip <n>`.
- `unpublish-events.js` uses `--nodes <id>` as its canary.

## Contents

- Import nodes from a CSV
- Export content to a CSV
- Unpublish events
- Upload a folder as media
- Redirects from a CSV
- Layout Builder blocks

## Import nodes from a CSV

`examples/import-csv.js --csv <file> --map <mapping.json>`. A mapping turns
CSV columns into form fields:

```json
{
  "contentType": "ps_events",
  "fields": {
    "title": { "template": "{First} {Last}", "required": true },
    "subtitle": "{Talk Title|TBD}",
    "event_start_date": { "template": "{Date}", "transform": "date" },
    "all_day": { "value": false }
  }
}
```

- `{Column|fallback}` uses the fallback when the column is blank.
- `transform` is one of `date`, `time`, `number`, `boolean`, `trim`, `upper`
  or `lower`.
- `value` is a literal. `required` aborts the run when the field resolves
  empty.
- Ready-made mappings are in `examples/mappings/`. Starter CSVs are in
  `examples/templates/`.

Useful options:

- `--unpublished` creates nodes unpublished. Use it unless the user asks
  otherwise.
- `--limit <n>` and `--skip <n>` run a canary and resume.
- `--set 'field={Col}'` adds or overrides a field for this run only.
- `--report <file>.json` writes a report.

Every row is built before the first create, so a bad row aborts the run up
front. A create with silently skipped fields counts as a failure.

## Export content to a CSV

`examples/export-csv.js --out content.csv [--type Event] [--status Published]`.

- `--field 'field_x[0][value]=Column'` adds a node field as a column. This
  costs one request per node.
- The export has the shape import reads, so you can export, edit and import
  back.

## Unpublish events

`examples/unpublish-events.js` lists published events. Use `--nodes 123
--execute` as the canary, then `--execute --report unpublish-report.json`.
`--max` (default 500) caps the run.

## Upload a folder as media

`examples/upload-documents.js --dir <folder> [--type document]`.

- The upload rules come from the site schema
  `schemas/sites/<host>/<type>.json`: size cap, allowed extensions, and
  whether to zip files that break them.
- Each media item is named from its content (slide title, heading, PDF title),
  falling back to the file name. Review the `name` column in the dry run. To
  override names, pass an edited copy of the report with `--names`.
- `--sources <csv>` copies each file's old URL into the report, ready for
  redirects.
- The report is `upload-report.csv`. `--resume` skips rows marked `uploaded`
  and never resends `unverified` rows.
- PDF titles need poppler's `pdftotext` on the host.

## Redirects from a CSV

`examples/sync-redirects.js --map redirect-map.csv`. The default columns are
`old_url` and `new_url`. When the CSV has a `status` column, only rows with
status `redirect` are sent.

- `--keep-existing-to <prefix>` leaves alone an existing redirect that already
  points under that prefix.
- Rows that give one path two destinations fail rather than guess.
- After each save, every old URL is requested and followed through same-site
  hops to confirm it lands on the destination.
- The report is `redirect-report.csv`, with columns `status`, `redirect_id`,
  `previous_destination`, `verified` and `note`.
- CDNs can keep serving a cached 404 for up to an hour. Later, run
  `--verify-only` to recheck without changing the site.
- Building the map from an upload: join `upload-report.csv`
  (`original_url`, `url`) into `old_url`, `new_url` columns. Old URLs must
  belong to the `BASE_URL` site. Rows for other hosts are skipped.

## Layout Builder blocks

`examples/update-layout-blocks.js --node <id> --plugin <pluginId> --field
'<form name>' [--value '<html>'] [--execute]`.

- Without `--value`, it shows what each matching block holds now.
- With `--value` (or `--value-file`) and `--execute`, it stages every
  matching block and then saves once. If any
  block fails to stage, it discards everything, so the live layout is
  untouched.
