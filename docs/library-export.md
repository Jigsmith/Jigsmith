# Gallery download format

**Settings → Download your gallery** links to `GET /settings/gallery.zip`, which
streams one ZIP with every artifact the signed-in person owns. Nothing reads the
file back in yet.

## Layout

```
README.txt                     What the file holds, for the person who opens it
manifest.json                  Library manifest, always the last entry
Trip-planner-3f2a91bc/         One folder per artifact
  source.html                  Editable source, byte for byte
  index.html                   Standalone page: assets and theme embedded
  widget-source.html           Glance source, if there is one
  home-widget.json             Home Screen widget definition, if there is one
  state.json                   The owner's saved data, a flat object of strings
  assets/<asset id>/<name>     Stored assets, byte for byte
  manifest.json                Artifact manifest
```

A folder name is up to 60 letters and digits of the title, in any script, plus
the start of the artifact ID. Names are unique even where case is ignored. Read
folder names from the manifest; do not derive them.

`index.html` is the document `GET /api/artifacts/:id/export` returns, so it
starts without saved data.

## Library manifest

| Field | Meaning |
|-------|---------|
| `format`, `version` | `jigsmith.library`, `1` |
| `exported_at` | When the download started, UTC |
| `artifacts[]` | `id`, `title`, `path` (folder), `manifest_path`, `missing_count` |
| `missing_count` | Files left out across every folder |

## Artifact manifest

| Field | Meaning |
|-------|---------|
| `format`, `version` | `jigsmith.artifact`, `1` |
| `artifact_id`, `render_origin` | Together they form the stored asset URLs in the source: `<render_origin>/a/<artifact_id>/assets/<asset id>` |
| `artifact` | `title`, `source_url`, `tier`, `look` (empty follows the gallery theme), `tags[]` with `name` and `color`, `created_at`, `updated_at` |
| `entry_page`, `pages[]` | Always one page, `main`, with `path` (standalone) and `source_path` |
| `widget` | `id` and `source_path`, if there is a glance |
| `home_widget_path`, `state_path` | Paths of those files |
| `assets[]` | The [Stored assets manifest](api.md#stored-data-imports) row, including `path` |
| `missing[]` | `path` and `reason` of each file left out |

Paths are relative to the folder and name only files that are present. Assets of
an earlier version are included when the current source or widget still names
them; their `source_url` is their stored URL.

`reason` is `not_stored` when the blob store no longer has the file, or has lost
an asset that `index.html` needs, and `too_large` when `index.html` would exceed
192 MiB. Any other failure ends the download.

The field names, `state.json` and asset paths follow the per-artifact bundle
designed in Exh-poaf, which never shipped. An importer can treat both alike,
except that this format adds fields, may list missing files, has its own format
name, and omits the permissions and the standalone widget page.

Within a version, readers must ignore fields they do not know. Removing a field
or changing its meaning needs a new version.

## What is left out

Earlier versions, Modify conversations, permissions, shares and share links,
connections, API keys and tokens, and the data recipients saved separately. In
an artifact whose saved data is shared, recipients edit the owner's data, so
their changes are in `state.json`. Artifacts shared *with* the person belong to
somebody else and are not included.

Source, saved data and source URLs are copied as they are. A secret someone
typed into an artifact is therefore in the file, which is not encrypted.

## Guarantees

- **Consistent artifacts.** Each artifact's source, widgets, saved data, asset
  list and metadata come from one database snapshot. Different artifacts may be
  from different moments. An artifact edited while its files are read is read
  again; one deleted meanwhile is left out.
- **Never a partial ZIP that looks whole.** After the headers are sent, a
  failure cuts the connection before the ZIP directory is written. The browser
  reports a failed download and the file does not open.
- **Bounded memory and disk.** The server works on one artifact at a time and
  assembles its folder in a temporary file. The largest thing held in memory is
  one `index.html`.
- **One download per account** at a time; another gets `429`. A reader that
  accepts nothing for two minutes is disconnected.
