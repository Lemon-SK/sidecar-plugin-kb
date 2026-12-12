/**
 * Sidecar SDK v1.1 runtime plugin "Knowledge Base" (`plugin.kb`) — CLIENT half (`index.tsx`).
 *
 * Bundled to `dist/client.mjs` at install time and imported in the browser from this app's own
 * `/api/plugins/plugin.kb/assets/client.mjs`. The installer rewrites `react` and `react/jsx-runtime` to shims, so the
 * components share the host's single React instance — but the bundle may import ONLY `react` and its own relative files:
 * no app modules, no `node:*`, no npm packages. That is why icons here are small inline SVGs instead of `lucide-react`,
 * and why the markdown renderer below is a local, dependency-free subset (headings, lists, quotes, code, emphasis, links).
 *
 * Two contributions:
 *  - `pages`: the full-screen knowledge base page mounted at `/p/plugin.kb` (it receives `{ subpath, apiBase }`);
 *  - `dashboardWidgets`: a compact published-articles summary card on the dashboard.
 *
 * Every data call is a same-origin `fetch` against `/api/p/plugin.kb/...`, i.e. this plugin's own `server.ts` behind the
 * host's permission gate (`requiresPermission` in the manifest). The server owns authorisation: a viewer only ever
 * receives published articles, whatever the browser asks for.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

/* -------------------------------------------------------------------------- */
/* Shapes                                                                     */
/* -------------------------------------------------------------------------- */

type ArticleStatus = 'published' | 'draft';
type StatusFilter = ArticleStatus | 'all';

type Article = {
    id: string;
    title: string;
    content: string;
    category: string;
    tags: string[];
    author: string;
    status: ArticleStatus;
    created_at: string;
    updated_at: string;
};

type ArticleDraft = {
    title: string;
    content: string;
    category: string;
    tags: string[];
    status: ArticleStatus;
};

/** Both host-supplied props are optional so a hand-mounted component still works in a standalone bundle. */
type PageProps = { subpath?: string; apiBase?: string };
type WidgetProps = { accountDisplayName?: string };

const DEFAULT_API_BASE = '/api/p/plugin.kb';
const MAX_TITLE = 200;
const MAX_TAG = 40;

const STATUS_FILTERS: readonly { id: StatusFilter; label: string }[] = [
    { id: 'all', label: 'All' },
    { id: 'published', label: 'Published' },
    { id: 'draft', label: 'Drafts' },
];

const EMPTY_DRAFT: ArticleDraft = { title: '', content: '', category: 'General', tags: [], status: 'published' };

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const asText = (value: unknown, fallback = '', max = 60_000): string =>
    typeof value === 'string' ? value.slice(0, max) : fallback;

const asTags = (value: unknown): string[] => {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const entry of value) {
        if (typeof entry !== 'string') continue;
        const tag = entry.trim().slice(0, MAX_TAG);
        const key = tag.toLowerCase();
        if (tag.length === 0 || seen.has(key)) continue;
        seen.add(key);
        tags.push(tag);
        if (tags.length >= 20) break;
    }
    return tags;
};

/** Defensive read of the plugin's own API: an unexpected shape yields `null`, never a crash. */
const parseArticle = (value: unknown): Article | null => {
    if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') return null;
    const category = asText(value.category, 'General', 60).trim();
    return {
        id: value.id,
        title: value.title.slice(0, MAX_TITLE),
        content: asText(value.content),
        category: category.length > 0 ? category : 'General',
        tags: asTags(value.tags),
        author: asText(value.author, 'System', 80),
        status: value.status === 'draft' ? 'draft' : 'published',
        created_at: asText(value.created_at, '', 40),
        updated_at: asText(value.updated_at, '', 40),
    };
};

type ListPayload = {
    items: Article[];
    categories: string[];
    counts: { published: number; draft: number };
    viewerScoped: boolean;
    error: string | null;
};

const emptyList = (error: string | null): ListPayload => ({
    items: [], categories: [], counts: { published: 0, draft: 0 }, viewerScoped: false, error,
});

const parseList = (body: unknown): ListPayload => {
    if (!isRecord(body)) return emptyList('unavailable');
    const error = typeof body.error === 'string' ? body.error : null;
    const items = Array.isArray(body.items)
        ? body.items.map(parseArticle).filter((item): item is Article => item !== null)
        : [];
    const categories = Array.isArray(body.categories)
        ? body.categories.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0).slice(0, 50)
        : [];
    const counts = isRecord(body.counts)
        ? { published: Number(body.counts.published ?? 0) || 0, draft: Number(body.counts.draft ?? 0) || 0 }
        : { published: 0, draft: 0 };
    return { items, categories, counts, viewerScoped: body.viewerScoped === true, error };
};

/** Same-origin JSON call with `credentials: 'same-origin'`; the session cookie is what authorises the request. */
const call = async (url: string, init?: RequestInit): Promise<unknown> => {
    const response = await fetch(url, {
        ...init,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
    });
    return response.json().catch(() => null) as Promise<unknown>;
};

const ERROR_COPY: Readonly<Record<string, string>> = Object.freeze({
    unavailable: 'The knowledge base is unavailable right now.',
    invalid_request: 'That request was rejected. Check the title, category and tags.',
    not_found: 'That article no longer exists. Refresh the list.',
    forbidden: 'You do not have permission to do that.',
});

const errorCopy = (code: string | null): string | null => (code ? ERROR_COPY[code] ?? 'The request failed. Try again.' : null);

const formatDate = (iso: string): string => {
    if (iso.length >= 10) return iso.slice(0, 10);
    return '';
};

const wordCount = (content: string): number => {
    const trimmed = content.trim();
    return trimmed.length === 0 ? 0 : trimmed.split(/\s+/).length;
};

/* -------------------------------------------------------------------------- */
/* Icons (inline SVG: the bundle cannot import an icon package)               */
/* -------------------------------------------------------------------------- */

type IconProps = { className?: string; width?: number; height?: number };

/** Every inline `<svg>` carries explicit `width`/`height`: the bundle may not import an icon package (SDK v1.1). */
const svg = ({ className, width = 16, height = 16 }: IconProps, path: ReactNode) => (
    <svg
        width={width} height={height}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={className}
    >
        {path}
    </svg>
);

const BookIcon = (props: IconProps) => svg(props, (
    <>
        <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H19v15H6.5A2.5 2.5 0 0 0 4 20.5z" />
        <path d="M4 20.5A2.5 2.5 0 0 1 6.5 18H19v3H6.5A2.5 2.5 0 0 1 4 20.5z" />
    </>
));

const SearchIcon = (props: IconProps) => svg(props, (
    <>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4.5 4.5" />
    </>
));

const PlusIcon = (props: IconProps) => svg(props, <path d="M12 5v14M5 12h14" />);

const ImportIcon = (props: IconProps) => svg(props, (
    <>
        <path d="M12 4v10" />
        <path d="m8 10 4 4 4-4" />
        <path d="M4 18h16" />
    </>
));

const PencilIcon = (props: IconProps) => svg(props, (
    <>
        <path d="M4 20h4l10-10a2.8 2.8 0 0 0-4-4L4 16z" />
        <path d="m13.5 6.5 4 4" />
    </>
));

const TrashIcon = (props: IconProps) => svg(props, (
    <>
        <path d="M4 7h16" />
        <path d="M9 7V4.5h6V7" />
        <path d="M6.5 7 7.5 20h9L17.5 7" />
        <path d="M10 11v5.5M14 11v5.5" />
    </>
));

const CloseIcon = (props: IconProps) => svg(props, <path d="m6 6 12 12M18 6 6 18" />);

const BackIcon = (props: IconProps) => svg(props, <path d="M15 5l-7 7 7 7" />);

const TagIcon = (props: IconProps) => svg(props, (
    <>
        <path d="M4 4h6.5L20 13.5 13.5 20 4 10.5z" />
        <circle cx="8" cy="8" r="1.4" />
    </>
));

/* -------------------------------------------------------------------------- */
/* Markdown (a small, dependency-free renderer)                              */
/* -------------------------------------------------------------------------- */

const INLINE_PATTERN = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\))/g;

const renderInline = (text: string, keyPrefix: string): ReactNode[] => {
    const nodes: ReactNode[] = [];
    let lastIndex = 0;
    let tokenIndex = 0;
    for (const match of text.matchAll(INLINE_PATTERN)) {
        const at = match.index ?? 0;
        if (at > lastIndex) nodes.push(text.slice(lastIndex, at));
        const token = match[0];
        const key = `${keyPrefix}-t${tokenIndex++}`;
        if (token.startsWith('**')) {
            nodes.push(<strong key={key} className="font-semibold text-zinc-900 dark:text-zinc-100">{token.slice(2, -2)}</strong>);
        } else if (token.startsWith('`')) {
            nodes.push(
                <code key={key} className="rounded bg-zinc-100 px-1 py-0.5 font-mono text-[0.82em] text-zinc-800 dark:bg-zinc-800 dark:text-zinc-200">
                    {token.slice(1, -1)}
                </code>,
            );
        } else if (token.startsWith('*')) {
            nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
        } else {
            const link = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token);
            const label = link?.[1] ?? token;
            const href = link?.[2] ?? '';
            const safe = /^(?:https?:\/\/|\/)/i.test(href);
            nodes.push(safe
                ? <a key={key} href={href} rel="noreferrer noopener" target={/^https?:/i.test(href) ? '_blank' : undefined} className="font-medium text-blue-600 underline decoration-blue-400/40 underline-offset-2 hover:decoration-blue-500 dark:text-blue-400">{label}</a>
                : <span key={key}>{label}</span>);
        }
        lastIndex = at + token.length;
    }
    if (lastIndex < text.length) nodes.push(text.slice(lastIndex));
    return nodes;
};

/** Renders a markdown subset as React nodes: never `innerHTML`, so article text can never inject markup. */
const Markdown = ({ source }: { source: string }) => {
    const blocks = useMemo<ReactNode[]>(() => {
        const lines = source.replace(/\r\n?/g, '\n').split('\n');
        const output: ReactNode[] = [];
        let paragraph: string[] = [];
        let quote: string[] = [];
        let listItems: string[] = [];
        let listOrdered = false;
        let codeLines: string[] | null = null;
        let codeLanguage = '';

        const flushParagraph = () => {
            if (paragraph.length === 0) return;
            const key = `p-${output.length}`;
            output.push(
                <p key={key} className="text-sm leading-6 text-zinc-700 dark:text-zinc-300">{renderInline(paragraph.join(' '), key)}</p>,
            );
            paragraph = [];
        };
        const flushQuote = () => {
            if (quote.length === 0) return;
            const key = `q-${output.length}`;
            output.push(
                <blockquote key={key} className="border-l-2 border-blue-400/60 pl-3 text-sm leading-6 text-zinc-600 italic dark:border-blue-500/50 dark:text-zinc-400">
                    {renderInline(quote.join(' '), key)}
                </blockquote>,
            );
            quote = [];
        };
        const flushList = () => {
            if (listItems.length === 0) return;
            const key = `l-${output.length}`;
            const Tag = listOrdered ? 'ol' : 'ul';
            output.push(
                <Tag key={key} className={`pl-5 text-sm leading-6 text-zinc-700 dark:text-zinc-300 ${listOrdered ? 'list-decimal' : 'list-disc'}`}>
                    {listItems.map((item, index) => (
                        <li key={`${key}-${index}`} className="pl-0.5">{renderInline(item, `${key}-${index}`)}</li>
                    ))}
                </Tag>,
            );
            listItems = [];
        };
        const flushCode = () => {
            if (codeLines === null) return;
            const key = `c-${output.length}`;
            output.push(
                <pre key={key} data-kb-code={codeLanguage || undefined} className="overflow-x-auto rounded-lg border border-zinc-200 bg-zinc-50 p-3 text-[12px] leading-5 text-zinc-800 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200">
                    <code className="font-mono">{codeLines.join('\n')}</code>
                </pre>,
            );
            codeLines = null;
            codeLanguage = '';
        };

        for (const line of lines) {
            const trimmed = line.trim();

            if (codeLines !== null) {
                if (trimmed.startsWith('```')) flushCode();
                else codeLines.push(line);
                continue;
            }
            if (trimmed.startsWith('```')) {
                flushParagraph();
                flushQuote();
                flushList();
                codeLines = [];
                codeLanguage = trimmed.slice(3).trim().slice(0, 40);
                continue;
            }
            if (trimmed.length === 0) {
                flushParagraph();
                flushQuote();
                flushList();
                continue;
            }
            if (/^(?:---+|\*\*\*+|___+)$/.test(trimmed)) {
                flushParagraph();
                flushQuote();
                flushList();
                output.push(<hr key={`h-${output.length}`} className="border-zinc-200 dark:border-zinc-700" />);
                continue;
            }
            const heading = /^(#{1,4})\s+(.*)$/.exec(trimmed);
            if (heading) {
                flushParagraph();
                flushQuote();
                flushList();
                const level = heading[1].length;
                const key = `h-${output.length}-${level}`;
                const content = renderInline(heading[2], key);
                const className = level === 1
                    ? 'mt-1 text-lg font-semibold text-zinc-900 dark:text-zinc-100'
                    : level === 2
                        ? 'mt-1 text-base font-semibold text-zinc-900 dark:text-zinc-100'
                        : 'mt-0.5 text-sm font-semibold text-zinc-900 dark:text-zinc-100';
                output.push(level === 1
                    ? <h3 key={key} className={className}>{content}</h3>
                    : level === 2
                        ? <h4 key={key} className={className}>{content}</h4>
                        : <h5 key={key} className={className}>{content}</h5>);
                continue;
            }
            if (trimmed.startsWith('>')) {
                flushParagraph();
                flushList();
                quote.push(trimmed.replace(/^>\s?/, ''));
                continue;
            }
            const bullet = /^[-*+]\s+(.*)$/.exec(trimmed);
            const ordered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
            if (bullet || ordered) {
                flushParagraph();
                flushQuote();
                const isOrdered = ordered !== null;
                if (listItems.length > 0 && listOrdered !== isOrdered) flushList();
                listOrdered = isOrdered;
                listItems.push((bullet?.[1] ?? ordered?.[1] ?? '').trim());
                continue;
            }
            flushQuote();
            flushList();
            paragraph.push(trimmed);
        }
        flushParagraph();
        flushQuote();
        flushList();
        flushCode();
        return output;
    }, [source]);

    if (source.trim().length === 0) {
        return <p className="text-sm leading-6 text-zinc-500">This article has no content yet. Choose Edit to write it.</p>;
    }
    return <div className="flex flex-col gap-3" data-kb-markdown>{blocks}</div>;
};

/* -------------------------------------------------------------------------- */
/* Small pieces                                                               */
/* -------------------------------------------------------------------------- */

const StatusBadge = ({ status }: { status: ArticleStatus }) => (
    <span
        data-kb-status={status}
        className={`inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
            status === 'published'
                ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                : 'border-amber-500/50 bg-amber-500/10 text-amber-300'
        }`}
    >
        {status === 'published' ? 'Published' : 'Draft'}
    </span>
);

const TagChips = ({ tags }: { tags: string[] }) => {
    if (tags.length === 0) return null;
    return (
        <ul className="flex flex-wrap items-center gap-1">
            {tags.map(tag => (
                <li
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-400"
                >
                    <TagIcon width={11} height={11} className="opacity-70" />
                    {tag}
                </li>
            ))}
        </ul>
    );
};

/* -------------------------------------------------------------------------- */
/* pages — full-screen knowledge base page                                    */
/* -------------------------------------------------------------------------- */

export const KnowledgeBasePage = ({ subpath = '', apiBase = DEFAULT_API_BASE }: PageProps) => {
    const base = typeof apiBase === 'string' && apiBase.startsWith('/api/p/') ? apiBase : DEFAULT_API_BASE;

    const [items, setItems] = useState<Article[]>([]);
    const [categories, setCategories] = useState<string[]>([]);
    const [counts, setCounts] = useState({ published: 0, draft: 0 });
    const [viewerScoped, setViewerScoped] = useState(false);
    const [search, setSearch] = useState('');
    const [term, setTerm] = useState('');
    const [category, setCategory] = useState('all');
    const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
    const [loading, setLoading] = useState(true);
    const [pending, setPending] = useState<string | null>(null);
    const [importing, setImporting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [reloadKey, setReloadKey] = useState(0);

    const [openId, setOpenId] = useState<string | null>(null);
    const [article, setArticle] = useState<Article | null>(null);
    const [detailLoading, setDetailLoading] = useState(false);
    const [mode, setMode] = useState<'read' | 'edit'>('read');
    const [draft, setDraft] = useState<ArticleDraft>(EMPTY_DRAFT);
    const [tagInput, setTagInput] = useState('');
    const [editorTab, setEditorTab] = useState<'write' | 'preview'>('write');
    const [confirmDelete, setConfirmDelete] = useState(false);
    /**
     * The host stamps the signed-in actor's security level on `<html data-security-level>`; only administrators may run the
     * one-time legacy import. The server enforces the same rule, so this only hides an action that would fail.
     */
    const [isAdmin, setIsAdmin] = useState(false);

    useEffect(() => {
        if (typeof document === 'undefined') return;
        setIsAdmin(document.documentElement.getAttribute('data-security-level') === 'administrator');
    }, []);

    const listCategories = useMemo(() => {
        const seen = new Set<string>(categories);
        for (const item of items) seen.add(item.category);
        return [...seen].sort((a, b) => a.localeCompare(b));
    }, [categories, items]);

    /** Without a `?search=`, the server returns the whole (viewer-scoped) list. */
    const load = useCallback(async () => {
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams();
            if (term.length > 0) params.set('search', term);
            if (category !== 'all') params.set('category', category);
            if (statusFilter !== 'all') params.set('status', statusFilter);
            const query = params.toString();
            const body = await call(`${base}/articles${query ? `?${query}` : ''}`);
            const parsed = parseList(body);
            setItems(parsed.items);
            setCategories(parsed.categories);
            setCounts(parsed.counts);
            setViewerScoped(parsed.viewerScoped);
            setError(errorCopy(parsed.error));
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setLoading(false);
        }
    }, [base, term, category, statusFilter]);

    useEffect(() => {
        void load();
    }, [load, reloadKey]);

    // A short debounce keeps typing from firing a request per keystroke.
    useEffect(() => {
        const timer = setTimeout(() => setTerm(search.trim()), 250);
        return () => clearTimeout(timer);
    }, [search]);

    const openArticle = useCallback(async (id: string) => {
        setOpenId(id);
        setMode('read');
        setConfirmDelete(false);
        setEditorTab('write');
        setError(null);
        setNotice(null);
        setArticle(current => (current?.id === id ? current : items.find(item => item.id === id) ?? null));
        setDetailLoading(true);
        try {
            const body = await call(`${base}/articles/${encodeURIComponent(id)}`);
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const parsed = parseArticle(record.item);
            if (parsed) setArticle(parsed);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setDetailLoading(false);
        }
    }, [base, items]);

    const startCreate = () => {
        setOpenId(null);
        setArticle(null);
        setDraft(EMPTY_DRAFT);
        setTagInput('');
        setMode('edit');
        setEditorTab('write');
        setConfirmDelete(false);
        setError(null);
        setNotice(null);
    };

    const startEdit = () => {
        if (!article) return;
        setDraft({
            title: article.title,
            content: article.content,
            category: article.category,
            tags: [...article.tags],
            status: article.status,
        });
        setTagInput('');
        setMode('edit');
        setEditorTab('write');
        setConfirmDelete(false);
        setError(null);
        setNotice(null);
    };

    const cancelEdit = () => {
        setMode('read');
        setDraft(EMPTY_DRAFT);
        setTagInput('');
        setError(null);
    };

    const addTag = () => {
        const candidate = tagInput.trim().slice(0, MAX_TAG);
        if (candidate.length === 0) return;
        setDraft(current => (current.tags.some(tag => tag.toLowerCase() === candidate.toLowerCase()) || current.tags.length >= 20
            ? current
            : { ...current, tags: [...current.tags, candidate] }));
        setTagInput('');
    };

    const removeTag = (tag: string) => {
        setDraft(current => ({ ...current, tags: current.tags.filter(entry => entry !== tag) }));
    };

    const save = async () => {
        const title = draft.title.trim().slice(0, MAX_TITLE);
        if (title.length === 0) {
            setError('An article needs a title.');
            return;
        }
        const editingId = openId;
        setPending('save');
        setError(null);
        setNotice(null);
        try {
            const payload = {
                title,
                content: draft.content,
                category: draft.category.trim().slice(0, 60) || 'General',
                tags: draft.tags,
                status: draft.status,
            };
            const body = editingId
                ? await call(`${base}/articles/${encodeURIComponent(editingId)}`, { method: 'PATCH', body: JSON.stringify(payload) })
                : await call(`${base}/articles`, { method: 'POST', body: JSON.stringify(payload) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const saved = parseArticle(record.item);
            setMode('read');
            setNotice(editingId ? 'Article updated.' : 'Article created.');
            if (saved) {
                setArticle(saved);
                setOpenId(saved.id);
            } else if (!editingId) {
                setOpenId(null);
                setArticle(null);
            }
            setReloadKey(key => key + 1);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const toggleStatus = async (item: Article) => {
        setPending('status');
        setError(null);
        setNotice(null);
        try {
            const next: ArticleStatus = item.status === 'published' ? 'draft' : 'published';
            const body = await call(`${base}/articles/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const saved = parseArticle(record.item);
            if (saved) setArticle(saved);
            setNotice(next === 'published' ? 'Article published.' : 'Article moved to drafts.');
            setReloadKey(key => key + 1);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const remove = async () => {
        if (!article) return;
        setPending('delete');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/articles/${encodeURIComponent(article.id)}`, { method: 'DELETE' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            setConfirmDelete(false);
            setArticle(null);
            setOpenId(null);
            setNotice('Article deleted.');
            setReloadKey(key => key + 1);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setPending(null);
        }
    };

    const importLegacy = async () => {
        setImporting(true);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/import-legacy`, { method: 'POST' });
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const imported = Number(record.imported ?? 0) || 0;
            setNotice(imported === 1 ? 'Imported 1 legacy article.' : `Imported ${imported} legacy articles.`);
            setReloadKey(key => key + 1);
        } catch {
            setError(ERROR_COPY.unavailable);
        } finally {
            setImporting(false);
        }
    };

    const showDetail = mode === 'edit' || openId !== null;

    return (
        <div className="space-y-6" data-plugin-extension="kb-home" data-kb-subpath={typeof subpath === 'string' ? subpath : ''}>
            {/* Top bar: search and actions. The host already renders the page header. */}
            <div className="app-panel flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative w-full">
                    <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-zinc-500">
                        <SearchIcon />
                    </span>
                    <label htmlFor="kb-search" className="sr-only">Search articles</label>
                    <input
                        id="kb-search"
                        type="search"
                        value={search}
                        onChange={event => setSearch(event.target.value)}
                        placeholder="Search titles, content and categories"
                        maxLength={80}
                        data-kb-search
                        className="app-control h-10 w-full pl-9 pr-4 text-sm"
                    />
                </div>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                    {isAdmin && (
                        <button
                            type="button"
                            onClick={() => { void importLegacy(); }}
                            disabled={importing}
                            data-kb-import
                            className="app-secondary-button text-xs"
                        >
                            <ImportIcon width={14} height={14} />
                            {importing ? 'Importing…' : 'Import legacy'}
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={startCreate}
                        data-kb-new
                        className="app-primary-button app-touch-target text-xs"
                    >
                        + New article
                    </button>
                </div>
            </div>

            {error && (
                <p role="alert" data-kb-error className="rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs leading-5 text-red-700 dark:text-red-300">
                    {error}
                </p>
            )}
            {notice && (
                <p role="status" data-kb-notice className="rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-2 text-xs leading-5 text-emerald-700 dark:text-emerald-300">
                    {notice}
                </p>
            )}

            <div className="grid gap-6 lg:grid-cols-[minmax(0,20rem)_minmax(0,1fr)]">
                {/* Filters and the article list. */}
                <div className={`app-panel flex-col gap-3 p-3 ${showDetail ? 'hidden lg:flex' : 'flex'}`} data-kb-list-panel>
                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Article status">
                        {STATUS_FILTERS.map(entry => (
                            <button
                                key={entry.id}
                                type="button"
                                onClick={() => setStatusFilter(entry.id)}
                                aria-pressed={statusFilter === entry.id}
                                data-kb-status-filter={entry.id}
                                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                                    statusFilter === entry.id
                                        ? 'border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-950'
                                        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                                }`}
                            >
                                {entry.label}
                            </button>
                        ))}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Article category">
                        <button
                            type="button"
                            onClick={() => setCategory('all')}
                            aria-pressed={category === 'all'}
                            data-kb-category="all"
                            className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                                category === 'all'
                                    ? 'border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-950'
                                    : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                            }`}
                        >
                            All categories
                        </button>
                        {listCategories.map(name => (
                            <button
                                key={name}
                                type="button"
                                onClick={() => setCategory(name)}
                                aria-pressed={category === name}
                                data-kb-category={name}
                                className={`rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                                    category === name
                                        ? 'border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-950'
                                        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                                }`}
                            >
                                {name}
                            </button>
                        ))}
                    </div>

                    <div className="flex items-center justify-between text-[11px] text-zinc-500" data-kb-result-count={items.length}>
                        <span>{loading ? 'Loading…' : `${items.length} ${items.length === 1 ? 'article' : 'articles'}`}</span>
                        {category !== 'all' && (
                            <button type="button" onClick={() => setCategory('all')} className="font-medium text-blue-400 hover:underline">
                                Clear category
                            </button>
                        )}
                    </div>

                    {loading ? (
                        <p className="text-xs leading-5 text-zinc-500" data-kb-loading>Loading articles…</p>
                    ) : items.length === 0 ? (
                        <div className="app-empty-state px-4 text-xs" data-kb-empty>
                            {term.length > 0 || category !== 'all' || statusFilter !== 'all'
                                ? 'No articles match these filters.'
                                : 'No articles yet. Create the first one, or import the legacy knowledge base.'}
                        </div>
                    ) : (
                        <ul className="flex max-h-[32rem] flex-col gap-1.5 overflow-y-auto pr-1" data-kb-list>
                            {items.map(item => (
                                <li key={item.id}>
                                    <button
                                        type="button"
                                        onClick={() => { void openArticle(item.id); }}
                                        data-kb-article={item.id}
                                        aria-current={openId === item.id ? 'true' : undefined}
                                        className={`flex w-full flex-col gap-1 rounded-lg border p-2.5 text-left transition ${
                                            openId === item.id
                                                ? 'border-blue-500/40 bg-blue-500/10'
                                                : 'border-zinc-800 hover:bg-zinc-900/60'
                                        }`}
                                    >
                                        <span className="flex items-start justify-between gap-2">
                                            <span className="line-clamp-2 text-sm font-medium text-zinc-900 dark:text-zinc-100">{item.title}</span>
                                            <StatusBadge status={item.status} />
                                        </span>
                                        <span className="flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-500">
                                            <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-medium text-zinc-300">{item.category}</span>
                                            {item.updated_at && <span>updated {formatDate(item.updated_at)}</span>}
                                            {item.tags.length > 0 && <span>· {item.tags.length === 1 ? '1 tag' : `${item.tags.length} tags`}</span>}
                                        </span>
                                        {item.content.trim().length > 0 && (
                                            <span className="line-clamp-2 text-[11px] leading-4 text-zinc-500">
                                                {item.content.replace(/[#>*`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)}
                                            </span>
                                        )}
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>

                {/* Reader or editor. */}
                <div className={`app-panel flex-col gap-4 p-5 sm:p-8 ${showDetail ? 'flex' : 'hidden lg:flex'}`} data-kb-detail-panel>
                    {mode === 'edit' ? (
                        <div className="flex flex-col gap-3" data-kb-editor>
                            <div className="flex items-center justify-between gap-2">
                                <button
                                    type="button"
                                    onClick={cancelEdit}
                                    className="inline-flex items-center gap-1 text-xs font-medium text-zinc-500 hover:text-zinc-200"
                                >
                                    <BackIcon width={14} height={14} />
                                    {openId ? 'Back to article' : 'Back to list'}
                                </button>
                                <div className="flex items-center gap-1 rounded-lg border border-zinc-800 p-0.5" role="group" aria-label="Editor view">
                                    {(['write', 'preview'] as const).map(tab => (
                                        <button
                                            key={tab}
                                            type="button"
                                            onClick={() => setEditorTab(tab)}
                                            aria-pressed={editorTab === tab}
                                            data-kb-editor-tab={tab}
                                            className={`rounded-md px-2.5 py-1 text-[11px] font-semibold capitalize transition ${
                                                editorTab === tab
                                                    ? 'bg-white text-zinc-950'
                                                    : 'text-zinc-400 hover:bg-zinc-800'
                                            }`}
                                        >
                                            {tab}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <label htmlFor="kb-title" className="sr-only">Article title</label>
                            <input
                                id="kb-title"
                                value={draft.title}
                                onChange={event => setDraft(current => ({ ...current, title: event.target.value }))}
                                maxLength={MAX_TITLE}
                                placeholder="Article title"
                                data-kb-title
                                className="app-control h-10 w-full px-3 text-base font-medium"
                            />

                            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                                <div className="flex flex-1 items-center gap-2">
                                    <label htmlFor="kb-category" className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Category</label>
                                    <input
                                        id="kb-category"
                                        value={draft.category}
                                        onChange={event => setDraft(current => ({ ...current, category: event.target.value }))}
                                        maxLength={60}
                                        list="kb-category-options"
                                        placeholder="General"
                                        data-kb-category-input
                                        className="app-control h-8 w-full max-w-[14rem] px-2 text-xs"
                                    />
                                    <datalist id="kb-category-options">
                                        {listCategories.map(name => <option key={name} value={name} />)}
                                    </datalist>
                                </div>
                                <div className="flex items-center gap-1 rounded-lg border border-zinc-800 p-0.5" role="group" aria-label="Publication status">
                                    {(['published', 'draft'] as const).map(status => (
                                        <button
                                            key={status}
                                            type="button"
                                            onClick={() => setDraft(current => ({ ...current, status }))}
                                            aria-pressed={draft.status === status}
                                            data-kb-status-toggle={status}
                                            className={`rounded-md px-2.5 py-1 text-[11px] font-semibold capitalize transition ${
                                                draft.status === status
                                                    ? status === 'published'
                                                        ? 'bg-emerald-600 text-white'
                                                        : 'bg-amber-500 text-white'
                                                    : 'text-zinc-400 hover:bg-zinc-800'
                                            }`}
                                        >
                                            {status}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="flex flex-col gap-1.5">
                                <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Tags</span>
                                <div className="flex flex-wrap items-center gap-1">
                                    {draft.tags.map(tag => (
                                        <span key={tag} className="inline-flex items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300">
                                            {tag}
                                            <button type="button" onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`} className="text-zinc-500 hover:text-red-400">
                                                <CloseIcon width={10} height={10} />
                                            </button>
                                        </span>
                                    ))}
                                    <label htmlFor="kb-tag" className="sr-only">Add a tag</label>
                                    <input
                                        id="kb-tag"
                                        value={tagInput}
                                        onChange={event => setTagInput(event.target.value)}
                                        onKeyDown={event => {
                                            if (event.key === 'Enter' || event.key === ',') {
                                                event.preventDefault();
                                                addTag();
                                            }
                                        }}
                                        onBlur={addTag}
                                        maxLength={MAX_TAG}
                                        placeholder={draft.tags.length === 0 ? 'Add a tag' : 'Add another'}
                                        data-kb-tag-input
                                        className="app-control h-7 w-32 px-2 text-[11px]"
                                    />
                                </div>
                            </div>

                            {editorTab === 'write' ? (
                                <label className="flex flex-col gap-1.5">
                                    <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Content (Markdown)</span>
                                    <textarea
                                        value={draft.content}
                                        onChange={event => setDraft(current => ({ ...current, content: event.target.value }))}
                                        rows={16}
                                        placeholder={'# Overview\n\nDescribe the problem and the fix.\n\n- Step one\n- Step two\n\n```\ncommand --flag\n```'}
                                        data-kb-content
                                        className="app-control min-h-[18rem] w-full resize-y px-3 py-2 font-mono text-xs leading-5"
                                    />
                                    <span className="text-[11px] text-zinc-500">{wordCount(draft.content)} words · Markdown: headings, lists, code blocks, links, bold and italic.</span>
                                </label>
                            ) : (
                                <div className="min-h-[18rem] rounded-lg border border-zinc-800 bg-zinc-950 p-3">
                                    <Markdown source={draft.content} />
                                </div>
                            )}

                            <div className="flex flex-wrap items-center justify-end gap-2">
                                <button type="button" onClick={cancelEdit} disabled={pending === 'save'} className="app-secondary-button text-xs">
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { void save(); }}
                                    disabled={pending === 'save' || draft.title.trim().length === 0}
                                    data-kb-save
                                    className="app-primary-button text-xs"
                                >
                                    {pending === 'save' ? 'Saving…' : openId ? 'Save changes' : 'Create article'}
                                </button>
                            </div>
                        </div>
                    ) : article ? (
                        <article className="flex flex-col gap-4" data-kb-reader={article.id}>
                            <button
                                type="button"
                                onClick={() => { setOpenId(null); setArticle(null); setConfirmDelete(false); }}
                                className="inline-flex items-center gap-1 self-start text-xs font-medium text-zinc-500 hover:text-zinc-200 lg:hidden"
                            >
                                <BackIcon width={14} height={14} />
                                All articles
                            </button>

                            <header className="flex flex-col gap-3">
                                <div className="flex flex-wrap items-start justify-between gap-3">
                                    <div className="flex min-w-0 flex-col gap-2">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="rounded bg-zinc-700 px-2 py-1 text-xs font-semibold uppercase tracking-wide text-zinc-300">
                                                {article.category}
                                            </span>
                                            <StatusBadge status={article.status} />
                                        </div>
                                        <h3 className="text-2xl font-semibold tracking-tight text-zinc-900 dark:text-zinc-100" data-kb-reader-title>
                                            {article.title}
                                        </h3>
                                    </div>
                                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                                        <button
                                            type="button"
                                            onClick={() => { void toggleStatus(article); }}
                                            disabled={pending === 'status'}
                                            data-kb-toggle-status={article.id}
                                            className="app-secondary-button text-xs"
                                        >
                                            {article.status === 'published' ? 'Unpublish' : 'Publish'}
                                        </button>
                                        <button
                                            type="button"
                                            onClick={startEdit}
                                            disabled={pending === 'status'}
                                            data-kb-edit={article.id}
                                            className="app-secondary-button text-xs"
                                        >
                                            <PencilIcon width={14} height={14} />
                                            Edit
                                        </button>
                                        <button
                                            type="button"
                                            onClick={() => setConfirmDelete(true)}
                                            data-kb-delete={article.id}
                                            aria-label={`Delete ${article.title}`}
                                            className="app-danger-button text-xs"
                                        >
                                            <TrashIcon width={14} height={14} />
                                            Delete
                                        </button>
                                    </div>
                                </div>

                                <p className="border-b border-zinc-800 pb-4 text-sm text-zinc-500">
                                    {article.author || 'System'}
                                    {article.updated_at ? ` · updated ${formatDate(article.updated_at)}` : ''}
                                    {article.created_at ? ` · created ${formatDate(article.created_at)}` : ''}
                                </p>

                                {confirmDelete && (
                                    <div role="alertdialog" aria-label="Confirm deletion" data-kb-delete-confirm className="flex flex-col gap-2 rounded-lg border border-red-500/30 bg-red-500/5 p-2.5 sm:flex-row sm:items-center sm:justify-between">
                                        <p className="text-xs leading-5 text-red-300">
                                            Delete “{article.title}”? This permanently removes the article and cannot be undone.
                                        </p>
                                        <div className="flex shrink-0 items-center gap-2">
                                            <button type="button" onClick={() => setConfirmDelete(false)} className="app-secondary-button text-xs">
                                                Cancel
                                            </button>
                                            <button
                                                type="button"
                                                onClick={() => { void remove(); }}
                                                disabled={pending === 'delete'}
                                                data-kb-delete-confirm-button
                                                className="app-danger-button text-xs"
                                            >
                                                {pending === 'delete' ? 'Deleting…' : 'Delete article'}
                                            </button>
                                        </div>
                                    </div>
                                )}

                                <TagChips tags={article.tags} />
                            </header>

                            <div>
                                {detailLoading ? <p className="text-xs text-zinc-500">Loading article…</p> : <Markdown source={article.content} />}
                            </div>
                        </article>
                    ) : (
                        <div className="flex min-h-[18rem] flex-col items-center justify-center gap-2 text-center" data-kb-placeholder>
                            <span className="flex h-10 w-10 items-center justify-center rounded-full border border-zinc-800 text-zinc-500">
                                <BookIcon width={18} height={18} />
                            </span>
                            <p className="text-sm font-medium text-zinc-300">No article selected</p>
                            <p className="max-w-xs text-xs leading-5 text-zinc-500">
                                Pick an article from the list to read it, or create a new one with <span className="font-medium">New article</span>.
                            </p>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

/* -------------------------------------------------------------------------- */
/* dashboardWidgets — compact published summary card                          */
/* -------------------------------------------------------------------------- */

export const KnowledgeBaseSummaryWidget = ({ accountDisplayName }: WidgetProps) => {
    const [articles, setArticles] = useState<Article[]>([]);
    const [count, setCount] = useState<number | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void call(`${DEFAULT_API_BASE}/articles?status=published&limit=5`)
            .then(body => {
                if (cancelled) return;
                const parsed = parseList(body);
                if (parsed.error) {
                    setFailed(true);
                    return;
                }
                setArticles(parsed.items.slice(0, 4));
                setCount(parsed.counts.published);
            })
            .catch(() => { if (!cancelled) setFailed(true); });
        return () => { cancelled = true; };
    }, []);

    const who = typeof accountDisplayName === 'string' && accountDisplayName.trim().length > 0
        ? accountDisplayName.trim().slice(0, 80)
        : 'this workspace';

    return (
        <section className="app-panel flex h-full flex-col gap-2 p-4" data-plugin-extension="kb-summary">
            <header className="flex flex-col gap-0.5">
                <p className="app-eyebrow">Knowledge Base</p>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Published articles</h3>
            </header>
            {failed ? (
                <p className="app-subtitle">The knowledge base is unavailable right now.</p>
            ) : count === null ? (
                <p className="app-subtitle" data-kb-summary-loading>Loading…</p>
            ) : (
                <>
                    <p className="app-subtitle" data-kb-summary-count={count}>
                        {count === 1 ? '1 published article' : `${count} published articles`} for {who}.
                    </p>
                    {articles.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-kb-summary-recent>
                            {articles.map(article => (
                                <li key={article.id} className="flex items-center justify-between gap-2">
                                    <a
                                        href="/p/plugin.kb"
                                        className="truncate text-xs text-zinc-700 hover:text-blue-600 hover:underline dark:text-zinc-300 dark:hover:text-blue-400"
                                    >
                                        • {article.title}
                                    </a>
                                    <span className="shrink-0 text-[10px] uppercase tracking-wide text-zinc-400">{article.category}</span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-xs leading-5 text-zinc-500">No published articles yet.</p>
                    )}
                </>
            )}
            <a href="/p/plugin.kb" className="mt-auto text-xs font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
                Open knowledge base
            </a>
        </section>
    );
};

/* -------------------------------------------------------------------------- */
/* Runtime bundle export                                                      */
/* -------------------------------------------------------------------------- */

/**
 * The documented runtime bundle shape: `export default { extensions: { <kind>: [{ id, component }] } }`. Ids match
 * `sidecar.plugin.json` (`pages[].id`, `extensions.dashboardWidgets[].id`); the host resolves the component for the
 * matched id and mounts it inside its own error boundary.
 */
export const extensions = {
    pages: [{ id: 'kb-home', component: KnowledgeBasePage }],
    dashboardWidgets: [{ id: 'kb-summary', component: KnowledgeBaseSummaryWidget }],
};

export default { extensions };
