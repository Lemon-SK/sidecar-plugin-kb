# Sidecar plugin — "Knowledge Base" (`plugin.kb`)

A standalone **Sidecar SDK v1.1 runtime plugin**: a private database schema, a server half behind
`/api/p/plugin.kb/...`, a full-screen knowledge base page at `/p/plugin.kb`, a dashboard summary widget and an AI
context provider. Nothing in this folder depends on the host app's source: it is installed as a folder, bundled by the
host, and uninstalled the same way — no rebuild, no restart, no registry entry.

| File | Purpose |
| --- | --- |
| `sidecar.plugin.json` | Manifest: id `plugin.kb`, version `1.0.0`, `sidecarCompat: ^1.1.0`, permissions (`read`, `write`, `manage_settings`), storage (`schema`, `kv`), the `kb-home` page, six `apiRoutes`, and the declarative `nav` + `dashboardWidgets` extensions. |
| `migrations/0001_init.sql` | The plugin's schema: `kb_articles` plus a `(status, updated_at)` index. Unqualified SQL only — the host applies it inside `plg_kb_<hash>`. |
| `server.ts` | The SERVER half, bundled to `dist/server.mjs`: the six route handlers (`ctx.db`, `ctx.actor`, `ctx.host.legacy.readKb`) and the `kb-context` AI context provider. Imports only `zod`. |
| `index.tsx` | The CLIENT half, bundled to `dist/client.mjs`: `KnowledgeBasePage` (search, category pills, reader, markdown editor, tag chips, publish/unpublish, delete confirmation, legacy import) and `KnowledgeBaseSummaryWidget`. Imports only `react`; icons are inline SVG and the markdown renderer is local. |

## Install

1. Sign in as an administrator and open **Settings → Modules**.
2. **Install Plugin → Local folder**, and point it at this folder. The manifest `id` identifies the plugin; the installed
   directory is named `plugin.kb`.
3. The install compiles both halves, validates `migrations/*.sql`, and seeds the plugin **disabled**.
4. Enable it in the lifecycle card. `kb_articles` is created the first time the plugin's database is opened.
5. Open **Knowledge Base** in the navigation, or go to `/p/plugin.kb`.

## API

All routes are same-origin, session-authorised, and gated by `requiresPermission` before the handler runs.

| Method | Path | Permission | Behaviour |
| --- | --- | --- | --- |
| `GET` | `articles` | `read` | List/filter with `?search=`, `?category=`, `?status=` (`published` \| `draft` \| `all`) and `?limit=`. Returns `{ items, categories, counts, viewerScoped }`. A viewer only ever receives published articles. |
| `GET` | `articles/:id` | `read` | One article with its full Markdown content. A viewer cannot read a draft (`404`). |
| `POST` | `articles` | `write` | Create. The author is the host-established actor. |
| `PATCH` | `articles/:id` | `write` | Change title, content, category, tags or `status` (`published` / `draft`). |
| `DELETE` | `articles/:id` | `write` | Delete one article. |
| `POST` | `import-legacy` | `manage_settings` | One-time copy of the platform Knowledge Base. Administrators only. |

Errors are fixed codes (`invalid_request`, `not_found`, `forbidden`, `unavailable`), never driver text.

## Import legacy articles

`POST /api/p/plugin.kb/import-legacy` calls the host's read-only export `ctx.host.legacy.readKb()` (which itself requires
an administrator and an enabled platform `kb` module), maps up to 2 000 legacy rows onto `kb_articles`, and inserts them
with `ON CONFLICT (id) DO NOTHING`. The response is `{ imported }` — the number of newly inserted rows — so running the
import twice is safe. Legacy ids are kept, as are their `createdAt` / `updatedAt` timestamps when present.

The page exposes the same operation as **Import legacy articles**.

## AI context

`kb-context` (declared in `extensionPoints.aiContextProviders`, implemented in `server.ts`) returns a bounded projection:
the published article count plus up to 20 published `{ title, category, tags }` records. It authorises against the
host-established actor and degrades to a fixed reason (`unauthenticated`, `unavailable`) instead of throwing. Because the
manifest declares it, a disabled plugin executes zero provider code.

## Storage

- **Schema** (`ctx.db`): `kb_articles` stores the articles, their JSONB tag list, the author and the publication status
  in the plugin's own schema. Every statement is parameterized and targets unqualified table names.
- **KV** (`ctx.store`): declared for future per-user preferences; this version keeps no personal records.

## Remove

**Remove from disk** in **Settings → Modules** disables the plugin and deletes the folder, keeping plugin data by
default. To also drop the schema, check the purge option and type `plugin.kb` or `Knowledge Base` exactly — that is
irreversible.

## Honest limits

- A plugin is trusted code: `permissions` is review metadata, not a sandbox.
- The markdown renderer is a deliberately small subset (headings, lists, quotes, code fences, emphasis, links) and renders
  React nodes, never raw HTML.
- Import is a copy, not a sync: later edits in the platform Knowledge Base are not reflected here.
