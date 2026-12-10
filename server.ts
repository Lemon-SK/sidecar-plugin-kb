/**
 * Sidecar SDK v1.1 runtime plugin "Knowledge Base" (`plugin.kb`) — SERVER half (`server.ts`).
 *
 * Bundled to `dist/server.mjs` at install time and imported ONLY by the host's runtime server loader, and only while this
 * plugin's persisted lifecycle row is `enabled`. It runs in the Sidecar process with the application's own privileges — it
 * is trusted code, not a sandbox.
 *
 * What the host gives this file (SDK 1.1 runtime server contract):
 *  - `ctx.db.query(text, params)` — parameterized SQL against THIS plugin's private schema. The host sets `search_path` to
 *    `plg_<slug>_<hash>` for every statement, so every table name is UNQUALIFIED (`kb_articles`, never `public.kb_articles`).
 *    Writes are denied while the plugin is disabled, and a statement must contain exactly one SQL statement.
 *  - `ctx.actor` (`{ userId, securityLevel, displayName }`, established by the host — never by request input),
 *    `ctx.params` (`articles/:id`), `ctx.query` (the query string, as strings), `ctx.body` (the parsed JSON body, write
 *    methods only), `ctx.method`, `ctx.path` and `ctx.host` (read-only tickets/contacts/kb plus `legacy.*` exports).
 *  - the `kb-context` AI context provider is called as `read(actor, input, { db, store, host })`, also after migrations.
 *
 * A handler returns plain JSON (sent as `200`), or `{ status, body }` when the status matters. The host owns
 * authentication, the permission check (`apiRoutes[].requiresPermission`), the 15 s timeout, the CSRF/origin rules and the
 * migration run that happens BEFORE the first handler call — so `kb_articles` already exists here.
 *
 * Import rules of the runtime server bundler are strict on purpose: only RELATIVE files and `zod`. No `node:*`, no npm
 * packages, no dynamic `import()`, no `require`. Failures return a fixed `{ error: '<code>' }`, never driver text.
 */
import { z } from 'zod';

/* -------------------------------------------------------------------------- */
/* Host-provided context (documented shape, narrowed defensively)             */
/* -------------------------------------------------------------------------- */

type SqlDatabase = {
    query<Row extends Record<string, unknown> = Record<string, unknown>>(
        text: string,
        params?: readonly unknown[],
    ): Promise<Row[]>;
};

/** The host-established actor: `{ userId, securityLevel, displayName }`. */
type Actor = { userId?: string; id?: string; displayName?: string; securityLevel?: string } | null | undefined;

/** The read-only legacy export used by `POST import-legacy` (administrators only, enforced by the host). */
type LegacyHostApi = {
    readonly legacy?: {
        readonly readKb?: () => Promise<{ articles?: unknown }>;
    };
};

type RouteContext = {
    readonly pluginId?: string;
    readonly method?: string;
    readonly path?: string;
    readonly params?: Record<string, string | undefined>;
    readonly query?: Record<string, string | undefined>;
    readonly body?: unknown;
    readonly actor?: Actor;
    readonly db?: SqlDatabase;
    readonly host?: LegacyHostApi | null;
};

/** A handler may answer with plain JSON (200) or with `{ status, body }`. */
const ok = (body: unknown, status = 200) => ({ status, body });
const fail = (status: number, code: string) => ({ status, body: { error: code } });

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

/** `ctx` is typed `unknown` by the host, so every field is narrowed instead of assumed. */
const asContext = (value: unknown): RouteContext => (isRecord(value) ? (value as RouteContext) : {});

const ARTICLE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const asArticleId = (value: unknown): string | null =>
    typeof value === 'string' && ARTICLE_ID.test(value) ? value : null;

/** The acting user as the host established it (never from request input). */
const actorLabel = (actor: Actor): string => {
    const name = typeof actor?.displayName === 'string' ? actor.displayName.trim().slice(0, 80) : '';
    if (name) return name;
    const id = actor?.userId ?? actor?.id;
    return typeof id === 'string' && id.length > 0 ? id.slice(0, 64) : 'System';
};

/* -------------------------------------------------------------------------- */
/* Shapes                                                                    */
/* -------------------------------------------------------------------------- */

const STATUSES = ['published', 'draft'] as const;
type ArticleStatus = (typeof STATUSES)[number];
/** `all` is a read-only view; it is never written to a row. */
type ArticleFilter = ArticleStatus | 'all';

const FILTERS: readonly ArticleFilter[] = ['published', 'draft', 'all'];
const asFilter = (value: unknown): ArticleFilter | null =>
    typeof value === 'string' && (FILTERS as readonly string[]).includes(value) ? (value as ArticleFilter) : null;

const MAX_TITLE = 200;
const MAX_CONTENT = 60_000;
const MAX_CATEGORY = 60;
const MAX_TAGS = 20;
const MAX_TAG = 40;
const DEFAULT_CATEGORY = 'General';
const MAX_LIST = 200;
const MAX_IMPORT = 2_000;
const IMPORT_CHUNK = 50;

const COLUMNS = `id, title, content, category, tags, author, status,
    to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
    to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at`;

const tagListSchema = z.array(z.string().trim().min(1).max(MAX_TAG)).max(MAX_TAGS);

const createSchema = z.object({
    title: z.string().trim().min(1).max(MAX_TITLE),
    content: z.string().max(MAX_CONTENT).optional(),
    category: z.string().trim().min(1).max(MAX_CATEGORY).optional(),
    tags: tagListSchema.optional(),
    status: z.enum(STATUSES).optional(),
}).strict();

const updateSchema = z.object({
    title: z.string().trim().min(1).max(MAX_TITLE).optional(),
    content: z.string().max(MAX_CONTENT).optional(),
    category: z.string().trim().min(1).max(MAX_CATEGORY).optional(),
    tags: tagListSchema.optional(),
    status: z.enum(STATUSES).optional(),
}).strict();

/** Normalises stored JSONB tags (an array, or a comma-separated string from an import) to a short string list. */
const normaliseTags = (value: unknown): string[] => {
    const raw = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const entry of raw) {
        if (typeof entry !== 'string') continue;
        const tag = entry.trim().slice(0, MAX_TAG);
        const key = tag.toLowerCase();
        if (tag.length === 0 || seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
        if (tags.length >= MAX_TAGS) break;
    }
    return tags;
};

const withTags = (row: Record<string, unknown>): Record<string, unknown> => ({ ...row, tags: normaliseTags(row.tags) });

/** A bounded read of one query-string value. */
const queryText = (ctx: RouteContext, key: string, max: number): string => {
    const raw = ctx.query?.[key];
    return typeof raw === 'string' ? raw.trim().slice(0, max) : '';
};

const queryLimit = (ctx: RouteContext): number => {
    const raw = Number.parseInt(queryText(ctx, 'limit', 8), 10);
    return Number.isFinite(raw) ? Math.min(MAX_LIST, Math.max(1, raw)) : MAX_LIST;
};

const isViewer = (actor: Actor): boolean => actor?.securityLevel === 'viewer';

/* -------------------------------------------------------------------------- */
/* Routes (ids match `apiRoutes[].id` in sidecar.plugin.json, exactly)         */
/* -------------------------------------------------------------------------- */

/**
 * GET articles — list/filter by `?search=`, `?category=` and `?status=` (`published` | `draft` | `all`).
 * A viewer only ever sees published articles, whatever the query string asks for.
 */
const listArticles = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const search = queryText(ctx, 'search', 80) || queryText(ctx, 'q', 80);
    const category = queryText(ctx, 'category', MAX_CATEGORY);
    const requested = asFilter(ctx.query?.status) ?? 'all';
    const limit = queryLimit(ctx);

    const where: string[] = [];
    const params: unknown[] = [];
    if (isViewer(ctx.actor)) {
        where.push(`status = 'published'`);
    } else if (requested !== 'all') {
        params.push(requested);
        where.push(`status = $${params.length}`);
    }
    if (category.length > 0 && category.toLowerCase() !== 'all') {
        params.push(category);
        where.push(`category = $${params.length}`);
    }
    if (search.length > 0) {
        params.push(`%${search}%`);
        where.push(`(title ILIKE $${params.length} OR content ILIKE $${params.length} OR category ILIKE $${params.length})`);
    }
    params.push(limit);

    try {
        const rows = await database.query(
            `SELECT ${COLUMNS} FROM kb_articles${where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''}
              ORDER BY updated_at DESC LIMIT $${params.length}`,
            params,
        );
        // Filter pills: every category that has at least one published article.
        const categoryRows = await database.query(
            `SELECT DISTINCT category FROM kb_articles WHERE status = 'published' ORDER BY category LIMIT 50`,
        );
        const counted = await database.query(
            `SELECT status, count(*)::int AS total FROM kb_articles GROUP BY status`,
        );
        const counts = { published: 0, draft: 0 };
        for (const row of counted) {
            if (row.status === 'published') counts.published = Number(row.total ?? 0);
            else if (row.status === 'draft') counts.draft = Number(row.total ?? 0);
        }
        // A viewer never learns how many drafts exist, only what they may read.
        if (isViewer(ctx.actor)) counts.draft = 0;
        return ok({
            items: rows.map(withTags),
            categories: categoryRows
                .map(row => (typeof row.category === 'string' ? row.category : ''))
                .filter(name => name.length > 0),
            counts,
            viewerScoped: isViewer(ctx.actor),
        });
    } catch {
        return fail(503, 'unavailable');
    }
};

/** GET articles/:id — one article with its full content. A viewer cannot read a draft. */
const getArticle = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asArticleId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = isViewer(ctx.actor)
            ? await database.query(`SELECT ${COLUMNS} FROM kb_articles WHERE id = $1 AND status = 'published'`, [id])
            : await database.query(`SELECT ${COLUMNS} FROM kb_articles WHERE id = $1`, [id]);
        return rows[0] ? ok({ item: withTags(rows[0]) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** POST articles — create one article. The author is the host-established actor, never request input. */
const createArticle = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const parsed = createSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');

    const tags = normaliseTags(parsed.data.tags);
    try {
        const rows = await database.query(
            `INSERT INTO kb_articles (id, title, content, category, tags, author, status)
             VALUES (gen_random_uuid()::text, $1, $2, $3, $4::jsonb, $5, $6)
             RETURNING ${COLUMNS}`,
            [
                parsed.data.title,
                parsed.data.content ?? '',
                parsed.data.category ?? DEFAULT_CATEGORY,
                JSON.stringify(tags),
                actorLabel(ctx.actor),
                parsed.data.status ?? 'published',
            ],
        );
        return ok({ item: rows[0] ? withTags(rows[0]) : null }, 201);
    } catch {
        return fail(503, 'unavailable');
    }
};

/** PATCH articles/:id — change the title, content, category, tags or published/draft status. */
const updateArticle = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asArticleId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');
    const parsed = updateSchema.safeParse(ctx.body);
    if (!parsed.success) return fail(400, 'invalid_request');
    const { title, content, category, tags, status } = parsed.data;
    if (title === undefined && content === undefined && category === undefined && tags === undefined && status === undefined) {
        return fail(400, 'invalid_request');
    }

    try {
        const rows = await database.query(
            `UPDATE kb_articles
                SET title = COALESCE($2, title), content = COALESCE($3, content), category = COALESCE($4, category),
                    tags = COALESCE($5::jsonb, tags), status = COALESCE($6, status), updated_at = now()
              WHERE id = $1
              RETURNING ${COLUMNS}`,
            [
                id,
                title ?? null,
                content ?? null,
                category ?? null,
                tags === undefined ? null : JSON.stringify(normaliseTags(tags)),
                status ?? null,
            ],
        );
        return rows[0] ? ok({ item: withTags(rows[0]) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/** DELETE articles/:id — remove one article. */
const deleteArticle = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    const id = asArticleId(ctx.params?.id);
    if (!id) return fail(400, 'invalid_request');

    try {
        const rows = await database.query('DELETE FROM kb_articles WHERE id = $1 RETURNING id', [id]);
        return rows[0] ? ok({ deleted: String(rows[0].id ?? id) }) : fail(404, 'not_found');
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* One-time legacy import (administrators only)                                */
/* -------------------------------------------------------------------------- */

type NormalisedLegacy = {
    id: string;
    title: string;
    content: string;
    category: string;
    tags: string[];
    author: string;
    status: ArticleStatus;
    createdAt: string | null;
    updatedAt: string | null;
};

const timestamp = (value: unknown): string | null => {
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
    return null;
};

const text = (value: unknown, max: number): string => (typeof value === 'string' ? value.slice(0, max) : '');

/** Maps one legacy row from `ctx.host.legacy.readKb()`; unreadable rows are skipped, never guessed. */
const normaliseLegacy = (value: unknown): NormalisedLegacy | null => {
    if (!isRecord(value)) return null;
    const id = asArticleId(value.id);
    const title = text(value.title, MAX_TITLE).trim();
    if (!id || title.length === 0) return null;
    const category = text(value.category, MAX_CATEGORY).trim();
    const author = text(value.author, 80).trim();
    return {
        id,
        title,
        content: text(value.content, MAX_CONTENT),
        category: category.length > 0 ? category : DEFAULT_CATEGORY,
        tags: normaliseTags(value.tags),
        author: author.length > 0 ? author : 'System',
        status: value.status === 'draft' ? 'draft' : 'published',
        createdAt: timestamp(value.createdAt ?? value.created_at),
        updatedAt: timestamp(value.updatedAt ?? value.updated_at),
    };
};

/**
 * POST import-legacy — copies the legacy platform Knowledge Base into this plugin once. `ON CONFLICT (id) DO NOTHING`
 * makes a repeated import idempotent; the response is `{ imported }`, the number of newly inserted rows.
 */
const importLegacy = async (raw: unknown) => {
    const ctx = asContext(raw);
    const database = ctx.db;
    if (!database) return fail(503, 'unavailable');

    if (ctx.actor?.securityLevel !== 'administrator') return fail(403, 'forbidden');
    const reader = ctx.host?.legacy?.readKb;
    if (typeof reader !== 'function') return fail(503, 'unavailable');

    let source: unknown;
    try {
        const exported = await reader();
        source = isRecord(exported) ? exported.articles : undefined;
    } catch (error) {
        // `forbidden` (not an administrator) stays a 403; a disabled legacy module is a temporary 503. No driver text escapes.
        const code = isRecord(error) ? error.code : undefined;
        return code === 'forbidden' ? fail(403, 'forbidden') : fail(503, 'unavailable');
    }
    if (!Array.isArray(source)) return fail(503, 'unavailable');

    const articles: NormalisedLegacy[] = [];
    for (const entry of source.slice(0, MAX_IMPORT)) {
        const article = normaliseLegacy(entry);
        if (article) articles.push(article);
    }
    if (articles.length === 0) return ok({ imported: 0 });

    let imported = 0;
    try {
        for (let start = 0; start < articles.length; start += IMPORT_CHUNK) {
            const chunk = articles.slice(start, start + IMPORT_CHUNK);
            const values = chunk.map((_, index) => {
                const base = index * 9;
                return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6}, $${base + 7}, COALESCE($${base + 8}::timestamptz, NOW()), COALESCE($${base + 9}::timestamptz, NOW()))`;
            }).join(', ');
            const params = chunk.flatMap(article => [
                article.id,
                article.title,
                article.content,
                article.category,
                JSON.stringify(article.tags),
                article.author,
                article.status,
                article.createdAt,
                article.updatedAt,
            ]);
            const rows = await database.query(
                `INSERT INTO kb_articles (id, title, content, category, tags, author, status, created_at, updated_at)
                 VALUES ${values}
                 ON CONFLICT (id) DO NOTHING
                 RETURNING id`,
                params,
            );
            imported += rows.length;
        }
        return ok({ imported });
    } catch {
        return fail(503, 'unavailable');
    }
};

/* -------------------------------------------------------------------------- */
/* AI context provider                                                        */
/* -------------------------------------------------------------------------- */

const kbContextProvider = {
    id: 'kb-context',
    label: 'Knowledge Base',
    scope: 'kb' as const,
    description: 'Published Knowledge Base article titles, categories and tags.',
    /** Validated by the host BEFORE `read` runs; this provider takes no input. */
    inputSchema: z.object({}).strict(),
    /**
     * Bounded, non-secret projection: at most 20 published titles with their category and tags. Authorisation is decided
     * from the host-established actor, and any failure degrades to a fixed reason instead of leaking driver text.
     */
    async read(actor: Actor, _input: unknown, ctx?: RouteContext) {
        const id = actor?.userId ?? actor?.id;
        if (typeof id !== 'string' || id.length === 0) {
            return { data: { available: false, reason: 'unauthenticated' } };
        }
        const database = ctx?.db;
        if (!database) return { data: { available: false, reason: 'unavailable' } };
        try {
            const rows = await database.query(
                `SELECT title, category, tags FROM kb_articles WHERE status = 'published' ORDER BY updated_at DESC LIMIT 20`,
            );
            const counted = await database.query(
                `SELECT count(*)::int AS published FROM kb_articles WHERE status = 'published'`,
            );
            return {
                data: {
                    available: true,
                    publishedCount: Number(counted[0]?.published ?? 0),
                    articles: rows.map(row => ({
                        title: text(row.title, 200).trim(),
                        category: text(row.category, MAX_CATEGORY).trim() || DEFAULT_CATEGORY,
                        tags: normaliseTags(row.tags),
                    })).filter(article => article.title.length > 0),
                },
                sources: [{ type: 'plugin', label: 'Knowledge Base', ref: 'plugin.kb' }],
            };
        } catch {
            return { data: { available: false, reason: 'unavailable' } };
        }
    },
};

/** SDK 1.1 server entry: route ids MUST match `apiRoutes[].id`; method, path and permission come from the manifest. */
export const routes = [
    { id: 'list-articles', handler: listArticles },
    { id: 'get-article', handler: getArticle },
    { id: 'create-article', handler: createArticle },
    { id: 'update-article', handler: updateArticle },
    { id: 'delete-article', handler: deleteArticle },
    { id: 'import-legacy', handler: importLegacy },
];

export const aiContextProviders = [kbContextProvider];

export default { routes, aiContextProviders };
