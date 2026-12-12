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
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
    { id: 'draft', label: 'Draft' },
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
    if (!isRecord(body) || (!Array.isArray(body.items) && !body.error)) return emptyList('unavailable');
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
    const body: unknown = await response.json().catch(() => null);
    if (response.ok === false && (!isRecord(body) || typeof body.error !== 'string')) {
        return { error: response.status === 404 ? 'not_found' : 'unavailable' };
    }
    return body;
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

const CopyIcon = (props: IconProps) => svg(props, (
    <>
        <rect x="9" y="9" width="11" height="11" rx="2" />
        <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </>
));

const CheckIcon = (props: IconProps) => svg(props, <path d="M5 13l4 4L19 7" />);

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

const copyText = async (text: string): Promise<boolean> => {
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // Fall through to execCommand fallback (e.g. plain HTTP / Tailscale origins).
    }
    try {
        const el = document.createElement('textarea');
        el.value = text;
        el.setAttribute('readonly', '');
        el.style.position = 'fixed';
        el.style.opacity = '0';
        document.body.appendChild(el);
        el.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(el);
        return ok;
    } catch {
        return false;
    }
};

const CodeBlock = ({ code, language }: { code: string; language: string }) => {
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setCopied(false), 1800);
        return () => window.clearTimeout(timer);
    }, [copied]);

    const handleCopy = async () => {
        if (await copyText(code)) setCopied(true);
    };

    return (
        <div className="relative overflow-hidden rounded-lg border border-zinc-200 bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900">
            {language ? (
                <div className="border-b border-zinc-200 bg-zinc-100/70 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:border-zinc-800 dark:bg-[#0d0d0f] dark:text-zinc-400">
                    {language}
                </div>
            ) : null}
            <button
                type="button"
                onClick={() => void handleCopy()}
                aria-label={copied ? 'Copied code' : 'Copy code'}
                title={copied ? 'Copied' : 'Copy code'}
                data-kb-code-copy
                style={{ top: language ? '0.25rem' : '0.5rem', right: '0.5rem' }}
                className="absolute z-10 inline-flex items-center gap-1 rounded-md border border-zinc-300 bg-white/90 px-2 py-1 text-[11px] font-medium text-zinc-700 transition hover:bg-zinc-100 hover:text-zinc-900 dark:border-zinc-700 dark:bg-zinc-800/80 dark:text-zinc-300 dark:hover:bg-zinc-800 dark:hover:text-white"
            >
                {copied ? <CheckIcon className="h-3.5 w-3.5 text-emerald-400" /> : <CopyIcon className="h-3.5 w-3.5" />}
                {copied ? <span>Copied</span> : null}
            </button>
            <pre
                data-kb-code={language || undefined}
                tabIndex={0}
                style={{ paddingRight: language ? undefined : '2.75rem' }}
                className="overflow-x-auto p-3 text-[12px] leading-5 text-zinc-800 dark:text-zinc-200"
            >
                <code className="font-mono">{code}</code>
            </pre>
        </div>
    );
};

const TASK_PATTERN = /^\[(\s*|[xX])\]\s+(.*)$/;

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
                <blockquote key={key} className="border-l-2 border-blue-400/60 pl-3 text-sm leading-6 text-zinc-400 italic dark:border-blue-500/50 dark:text-zinc-400">
                    {renderInline(quote.join(' '), key)}
                </blockquote>,
            );
            quote = [];
        };
        const flushList = () => {
            if (listItems.length === 0) return;
            const key = `l-${output.length}`;
            const Tag = listOrdered ? 'ol' : 'ul';
            const hasTasks = !listOrdered && listItems.some(item => TASK_PATTERN.test(item));
            output.push(
                <Tag
                    key={key}
                    style={hasTasks ? { listStyle: 'none', paddingLeft: 0 } : undefined}
                    className={`space-y-1 text-sm leading-6 text-zinc-700 dark:text-zinc-300 ${hasTasks ? '' : `pl-5 ${listOrdered ? 'list-decimal' : 'list-disc'}`}`}
                >
                    {listItems.map((item, index) => {
                        const task = !listOrdered ? TASK_PATTERN.exec(item) : null;
                        if (task) {
                            const checked = task[1].toLowerCase() === 'x';
                            return (
                                <li key={`${key}-${index}`} className="flex items-start gap-2" data-kb-task={checked ? 'checked' : 'unchecked'}>
                                    <input
                                        type="checkbox"
                                        checked={checked}
                                        disabled
                                        readOnly
                                        aria-label={checked ? 'Completed item' : 'Incomplete item'}
                                        style={{ marginTop: '0.25rem' }}
                                        className="h-4 w-4 shrink-0 rounded border-zinc-600"
                                    />
                                    <span style={checked ? { textDecoration: 'line-through', opacity: 0.65 } : undefined}>
                                        {renderInline(task[2], `${key}-${index}`)}
                                    </span>
                                </li>
                            );
                        }
                        return <li key={`${key}-${index}`} className="pl-0.5">{renderInline(item, `${key}-${index}`)}</li>;
                    })}
                </Tag>,
            );
            listItems = [];
        };
        const flushCode = () => {
            if (codeLines === null) return;
            const key = `c-${output.length}`;
            output.push(<CodeBlock key={key} code={codeLines.join('\n')} language={codeLanguage} />);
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
            const standaloneTask = TASK_PATTERN.test(trimmed) ? trimmed : null;
            const ordered = /^\d+[.)]\s+(.*)$/.exec(trimmed);
            if (bullet || standaloneTask || ordered) {
                flushParagraph();
                flushQuote();
                const isOrdered = ordered !== null;
                if (listItems.length > 0 && listOrdered !== isOrdered) flushList();
                listOrdered = isOrdered;
                listItems.push((bullet?.[1] ?? standaloneTask ?? ordered?.[1] ?? '').trim());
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
        return <p className="text-sm leading-6 text-zinc-400">This article has no content yet.</p>;
    }
    return <div className="flex flex-col gap-3" data-kb-markdown>{blocks}</div>;
};

/* -------------------------------------------------------------------------- */
/* Small pieces                                                               */
/* -------------------------------------------------------------------------- */

const StatusBadge = ({ status }: { status: ArticleStatus }) => (
    <span
        data-kb-status={status}
        className={`inline-flex shrink-0 items-center rounded-md border px-2 py-0.5 text-xs font-semibold uppercase tracking-wide ${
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
        <ul className="mt-auto flex flex-wrap gap-1.5">
            {tags.map(tag => (
                <li
                    key={tag}
                    className="inline-flex min-w-0 items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-400"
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

const articleFromUrl = () => typeof window === 'undefined'
    ? null
    : new URLSearchParams(window.location.search).get('article') || null;

const articlePath = (id: string, path = '/p/plugin.kb') => path + '?article=' + encodeURIComponent(id);

const CategoryBadge = ({ name }: { name: string }) => (
    <span className="rounded bg-zinc-800 px-2 py-1 text-xs font-semibold uppercase tracking-wide text-zinc-300 dark:bg-zinc-700">
        {name}
    </span>
);

const filterClass = (active: boolean) =>
    'rounded-lg border px-3 py-1.5 text-xs font-semibold transition ' + (active
        ? 'border-zinc-900 bg-zinc-900 text-white dark:border-white dark:bg-white dark:text-zinc-950'
        : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800');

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

    const [openId, setOpenId] = useState(articleFromUrl);
    const [article, setArticle] = useState<Article | null>(null);
    const [detailLoading, setDetailLoading] = useState(Boolean(openId));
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

    const readOnly = viewerScoped || (typeof document !== 'undefined' && document.documentElement.dataset.securityLevel === 'viewer');
    const showList = !openId && mode === 'read';
    const page = useRef<HTMLDivElement>(null);
    const routeVersion = useRef(0);
    const listRequest = useRef(0);
    const detailRequest = useRef(0);

    // History traversal also cancels UI updates from requests started on the previous page.
    const switchPage = useCallback((id: string | null, saved: Article | null = null) => {
        ++routeVersion.current;
        ++listRequest.current;
        ++detailRequest.current;
        setOpenId(id);
        setArticle(saved);
        setMode('read');
        setConfirmDelete(false);
        setDraft(EMPTY_DRAFT);
        setTagInput('');
        setPending(null);
        setImporting(false);
        setError(null);
        setNotice(null);
        setDetailLoading(Boolean(id && !saved));
        setLoading(!id);
        setReloadKey(key => key + 1);
    }, []);

    const navigate = (id: string | null, saved: Article | null = null, replace = false) => {
        const path = window.location.pathname;
        const url = id ? articlePath(id, path) : path;
        if (replace) window.history.replaceState(window.history.state, '', url);
        else window.history.pushState(window.history.state, '', url);
        switchPage(id, saved);
    };

    useEffect(() => {
        const onPopState = () => switchPage(articleFromUrl());
        window.addEventListener('popstate', onPopState);
        return () => window.removeEventListener('popstate', onPopState);
    }, [switchPage]);

    useEffect(() => {
        if (!routeVersion.current || mode === 'edit') return;
        page.current?.focus({ preventScroll: true });
        page.current?.scrollIntoView?.({ block: 'start' });
    }, [openId, mode]);

    const load = useCallback(async () => {
        const request = ++listRequest.current;
        setLoading(true);
        setError(null);
        try {
            const params = new URLSearchParams();
            if (term.length > 0) params.set('search', term);
            if (category !== 'all') params.set('category', category);
            if (statusFilter !== 'all') params.set('status', statusFilter);
            const query = params.toString();
            const body = await call(`${base}/articles${query ? `?${query}` : ''}`);
            if (request !== listRequest.current) return;
            const parsed = parseList(body);
            setItems(parsed.items);
            setCategories(parsed.categories);
            setCounts(parsed.counts);
            setViewerScoped(parsed.viewerScoped);
            setError(errorCopy(parsed.error));
        } catch {
            if (request === listRequest.current) {
                setItems([]);
                setError(ERROR_COPY.unavailable);
            }
        } finally {
            if (request === listRequest.current) setLoading(false);
        }
    }, [base, term, category, statusFilter]);

    useEffect(() => {
        if (!showList) return;
        void load();
        return () => { ++listRequest.current; };
    }, [showList, load, reloadKey]);

    // A short debounce keeps typing from firing a request per keystroke.
    useEffect(() => {
        const timer = setTimeout(() => setTerm(search.trim()), 250);
        return () => clearTimeout(timer);
    }, [search]);

    const loadArticle = useCallback(async (id: string) => {
        const request = ++detailRequest.current;
        setError(null);
        setDetailLoading(true);
        try {
            const body = await call(`${base}/articles/${encodeURIComponent(id)}`);
            if (request !== detailRequest.current) return;
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const parsed = parseArticle(record.item);
            if (!parsed || parsed.id !== id) throw new Error();
            setArticle(parsed);
        } catch {
            if (request === detailRequest.current) {
                setError(ERROR_COPY.unavailable);
            }
        } finally {
            if (request === detailRequest.current) setDetailLoading(false);
        }
    }, [base]);

    useEffect(() => {
        if (!openId || article?.id === openId) return;
        void loadArticle(openId);
        return () => { ++detailRequest.current; };
    }, [openId, article?.id, loadArticle, reloadKey]);

    const startCreate = () => {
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
        const version = routeVersion.current;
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
            if (version !== routeVersion.current) return;
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const saved = parseArticle(record.item);
            if (!saved) throw new Error();
            if (editingId) {
                setArticle(saved);
                setMode('read');
            } else {
                navigate(saved.id, saved);
            }
            setNotice(editingId ? 'Article updated.' : 'Article created.');
        } catch {
            if (version === routeVersion.current) setError(ERROR_COPY.unavailable);
        } finally {
            if (version === routeVersion.current) setPending(null);
        }
    };

    const toggleStatus = async (item: Article) => {
        const version = routeVersion.current;
        setPending('status');
        setError(null);
        setNotice(null);
        try {
            const next: ArticleStatus = item.status === 'published' ? 'draft' : 'published';
            const body = await call(`${base}/articles/${encodeURIComponent(item.id)}`, { method: 'PATCH', body: JSON.stringify({ status: next }) });
            if (version !== routeVersion.current) return;
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const saved = parseArticle(record.item);
            if (!saved) throw new Error();
            setArticle(saved);
            setNotice(next === 'published' ? 'Article published.' : 'Article moved to drafts.');
        } catch {
            if (version === routeVersion.current) setError(ERROR_COPY.unavailable);
        } finally {
            if (version === routeVersion.current) setPending(null);
        }
    };

    const remove = async () => {
        if (!article) return;
        const version = routeVersion.current;
        setPending('delete');
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/articles/${encodeURIComponent(article.id)}`, { method: 'DELETE' });
            if (version !== routeVersion.current) return;
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            if (record.deleted !== article.id) throw new Error();
            navigate(null, null, true);
            setNotice('Article deleted.');
        } catch {
            if (version === routeVersion.current) setError(ERROR_COPY.unavailable);
        } finally {
            if (version === routeVersion.current) setPending(null);
        }
    };

    const importLegacy = async () => {
        const version = routeVersion.current;
        setImporting(true);
        setError(null);
        setNotice(null);
        try {
            const body = await call(`${base}/import-legacy`, { method: 'POST' });
            if (version !== routeVersion.current) return;
            const record = isRecord(body) ? body : {};
            if (typeof record.error === 'string') {
                setError(errorCopy(record.error));
                return;
            }
            const imported = Number(record.imported ?? 0) || 0;
            setNotice(imported === 1 ? 'Imported 1 legacy article.' : `Imported ${imported} legacy articles.`);
            setReloadKey(key => key + 1);
        } catch {
            if (version === routeVersion.current) setError(ERROR_COPY.unavailable);
        } finally {
            if (version === routeVersion.current) setImporting(false);
        }
    };

    const list = showList && (
        <div className="space-y-6" data-kb-list-panel>
            {/* Top bar: search and actions. The host already renders the page header. */}
            <div className="app-panel flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="relative min-w-0 flex-1">
                    <span className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-zinc-400">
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
                        className="app-control h-10 min-w-0 w-full pl-9 pr-4 text-sm"
                    />
                </div>
                {!readOnly && (
                    <div data-requires-write className="flex min-w-0 flex-wrap items-center gap-2">
                        {isAdmin && (
                            <button
                                type="button"
                                onClick={() => { void importLegacy(); }}
                                disabled={importing}
                                data-requires-write
                                data-kb-import
                                className="app-secondary-button app-touch-target"
                            >
                                <ImportIcon width={14} height={14} />
                                {importing ? 'Importing…' : 'Import legacy'}
                            </button>
                        )}
                        <button
                            type="button"
                            onClick={startCreate}
                            disabled={importing}
                            data-requires-write
                            data-kb-new
                            className="app-primary-button app-touch-target"
                        >
                            <PlusIcon width={14} height={14} /> New article
                        </button>
                    </div>
                )}
            </div>

            <div className="space-y-3">
                {!readOnly && (
                    <div className="flex flex-wrap items-center gap-1.5" data-requires-write role="group" aria-label="Article status">
                        {STATUS_FILTERS.map(entry => (
                            <button
                                key={entry.id}
                                type="button"
                                onClick={() => setStatusFilter(entry.id)}
                                aria-pressed={statusFilter === entry.id}
                                data-kb-status-filter={entry.id}
                                className={filterClass(statusFilter === entry.id)}
                            >
                                {entry.label}{entry.id !== 'all' && ` (${counts[entry.id]})`}
                            </button>
                        ))}
                    </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Article category">
                    {['all', ...listCategories.filter(name => name !== 'all')].map(name => (
                        <button
                            key={name}
                            type="button"
                            onClick={() => setCategory(name)}
                            aria-pressed={category === name}
                            data-kb-category={name}
                            className={filterClass(category === name)}
                        >
                            {name === 'all' ? 'All categories' : name}
                        </button>
                    ))}
                </div>
            </div>

            {loading ? (
                <p role="status" className="text-sm text-zinc-400" data-kb-loading>Loading articles…</p>
            ) : error && !items.length ? (
                <button type="button" className="app-secondary-button app-touch-target" onClick={() => void load()}>Retry loading articles</button>
            ) : !items.length ? (
                <div className="app-empty-state flex-col gap-3 px-4" style={{ color: '#a1a1aa' }} role="status" data-kb-empty>
                    {term || category !== 'all' || statusFilter !== 'all' ? (
                        <>
                            No articles match these filters.
                            <button
                                type="button"
                                className="app-secondary-button app-touch-target"
                                onClick={() => { setSearch(''); setTerm(''); setCategory('all'); setStatusFilter('all'); }}
                            >
                                Clear filters
                            </button>
                        </>
                    ) : 'No articles yet.'}
                </div>
            ) : (
                <>
                    <p className="sr-only" role="status" data-kb-result-count={items.length}>
                        {items.length === 1 ? '1 article' : `${items.length} articles`}
                    </p>
                    <ul className="grid grid-cols-1 gap-6 md:grid-cols-2 xl:grid-cols-3" data-kb-list>
                        {items.map(item => (
                            <li key={item.id} className="min-w-0">
                                <a
                                    href={articlePath(item.id, window.location.pathname)}
                                    onClick={event => {
                                        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
                                        event.preventDefault();
                                        navigate(item.id);
                                    }}
                                    data-kb-article={item.id}
                                    className="app-panel app-panel-interactive flex h-full flex-col gap-3 p-5 text-left sm:p-6"
                                >
                                    <div className="flex flex-wrap items-center gap-2">
                                        <CategoryBadge name={item.category} />
                                        <StatusBadge status={item.status} />
                                        {item.updated_at && (
                                            <time dateTime={item.updated_at} className="ml-auto text-xs text-zinc-400">
                                                {formatDate(item.updated_at)}
                                            </time>
                                        )}
                                    </div>
                                    <h2 className="text-lg font-semibold tracking-tight text-zinc-100">{item.title}</h2>
                                    <div className="flex-1">
                                        <p className="line-clamp-3 text-sm leading-6 text-zinc-400">
                                            {item.content.replace(/[#>*`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) || 'No content yet.'}
                                        </p>
                                    </div>
                                    <TagChips tags={item.tags} />
                                </a>
                            </li>
                        ))}
                    </ul>
                </>
            )}
        </div>
    );

    const reader = openId && mode === 'read' && (
        <div className="space-y-4" data-kb-detail-panel>
            <div className="flex flex-wrap items-center justify-between gap-3">
                <button type="button" className="app-secondary-button app-touch-target" onClick={() => navigate(null)} disabled={pending !== null}>
                    <BackIcon /> Back to articles
                </button>
                {article && !readOnly && (
                    <div className="flex flex-wrap items-center gap-2" data-requires-write>
                        <button
                            type="button"
                            className="app-secondary-button app-touch-target"
                            onClick={startEdit}
                            disabled={pending !== null}
                            data-requires-write
                            data-kb-edit={article.id}
                        >
                            <PencilIcon /> Edit article
                        </button>
                        <button
                            type="button"
                            className="app-secondary-button app-touch-target"
                            onClick={() => { setConfirmDelete(false); void toggleStatus(article); }}
                            disabled={pending !== null}
                            data-requires-write
                            data-kb-toggle-status={article.id}
                        >
                            {pending === 'status' ? 'Updating…' : article.status === 'published' ? 'Unpublish' : 'Publish'}
                        </button>
                        <button
                            type="button"
                            className="app-danger-button app-touch-target"
                            onClick={() => setConfirmDelete(true)}
                            disabled={pending !== null || confirmDelete}
                            data-requires-write
                            data-kb-delete={article.id}
                        >
                            <TrashIcon /> Delete
                        </button>
                    </div>
                )}
            </div>
            {article ? (
                <>
                    {confirmDelete && (
                        <div data-requires-write role="alertdialog" aria-label="Confirm deletion" data-kb-delete-confirm className="flex flex-col gap-2 rounded-lg border border-red-500/30 bg-red-500/5 p-2.5 sm:flex-row sm:items-center sm:justify-between">
                            <p className="text-xs leading-5 text-red-300">
                                Delete “{article.title}”? This permanently removes the article and cannot be undone.
                            </p>
                            <div className="flex flex-wrap items-center gap-2">
                                <button type="button" autoFocus disabled={pending !== null} onClick={() => setConfirmDelete(false)} className="app-secondary-button app-touch-target">
                                    Cancel
                                </button>
                                <button
                                    type="button"
                                    onClick={() => { void remove(); }}
                                    disabled={pending === 'delete'}
                                    data-requires-write
                                    data-kb-delete-confirm-button
                                    className="app-danger-button app-touch-target"
                                >
                                    {pending === 'delete' ? 'Deleting…' : 'Delete article'}
                                </button>
                            </div>
                        </div>
                    )}
                    <article className="app-panel min-w-0 space-y-6 p-5 sm:p-8" data-kb-reader={article.id}>
                        <header className="space-y-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <CategoryBadge name={article.category} />
                                <StatusBadge status={article.status} />
                                <TagChips tags={article.tags} />
                            </div>
                            <h2
                                className="text-2xl font-semibold tracking-tight text-zinc-100"
                                style={{ fontSize: 'clamp(1.5rem, 4.6875vw, 1.875rem)', lineHeight: 1.2 }}
                                data-kb-reader-title
                            >
                                {article.title}
                            </h2>
                            <p className="border-b border-zinc-800 pb-4 text-sm text-zinc-500">
                                {article.author || 'System'}
                                {article.updated_at && ` · Updated ${formatDate(article.updated_at)}`}
                            </p>
                        </header>
                        {article.status === 'draft' && (
                            <p className="rounded-lg border border-amber-900/70 bg-amber-950/40 p-3 text-sm text-amber-300">
                                This article is a draft. Publish it to make it available to viewers.
                            </p>
                        )}
                        <Markdown source={article.content} />
                    </article>
                </>
            ) : detailLoading || !error ? (
                <p role="status" className="app-panel p-5 text-sm text-zinc-400" data-kb-loading>Loading article…</p>
            ) : (
                <div className="app-empty-state flex-col gap-3 px-4" data-kb-placeholder>
                    <BookIcon width={24} height={24} />
                    <p className="text-sm text-zinc-300">{error === ERROR_COPY.not_found ? 'Article not found' : 'Unable to load article'}</p>
                    <button type="button" className="app-secondary-button app-touch-target" onClick={() => void loadArticle(openId)}>Retry</button>
                </div>
            )}
        </div>
    );

    return (
        <div
            ref={page}
            tabIndex={-1}
            className="app-page min-w-0 space-y-6"
            style={{ overflowWrap: 'anywhere' }}
            data-plugin-extension="kb-home"
            data-kb-subpath={typeof subpath === 'string' ? subpath : ''}
        >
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

            {list}
            {reader}
            {mode === 'edit' && (
                <fieldset disabled={pending === 'save'} className="app-panel min-w-0 space-y-4 p-5 sm:p-6" data-requires-write data-kb-editor>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <h2 className="text-xl font-semibold text-zinc-100">{openId ? 'Edit article' : 'New article'}</h2>
                        <div className="flex items-center gap-1 rounded-lg border border-zinc-800 p-0.5" role="group" aria-label="Editor view">
                            {(['write', 'preview'] as const).map(tab => (
                                <button
                                    key={tab}
                                    type="button"
                                    onClick={() => setEditorTab(tab)}
                                    aria-pressed={editorTab === tab}
                                    data-kb-editor-tab={tab}
                                    className={`app-touch-target rounded-md px-2.5 py-1 text-xs font-semibold capitalize transition ${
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
                        autoFocus id="kb-title"
                        value={draft.title}
                        onChange={event => setDraft(current => ({ ...current, title: event.target.value }))}
                        maxLength={MAX_TITLE}
                        placeholder="Article title"
                        data-kb-title
                        className="app-control app-touch-target min-w-0 w-full px-3 text-base font-medium"
                    />

                    <div className="flex flex-wrap items-center gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-2">
                            <label htmlFor="kb-category" className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Category</label>
                            <input
                                id="kb-category"
                                value={draft.category}
                                onChange={event => setDraft(current => ({ ...current, category: event.target.value }))}
                                maxLength={60}
                                list="kb-category-options"
                                placeholder="General"
                                data-kb-category-input
                                className="app-control app-touch-target min-w-0 w-full max-w-[14rem] px-2 text-xs"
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
                                    className={`app-touch-target rounded-md px-2.5 py-1 text-xs font-semibold capitalize transition ${
                                        draft.status === status
                                            ? status === 'published'
                                                ? 'bg-emerald-950/60 text-emerald-300'
                                                : 'bg-amber-500 text-zinc-950'
                                            : 'text-zinc-400 hover:bg-zinc-800'
                                    }`}
                                >
                                    {status}
                                </button>
                            ))}
                        </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                        <span className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Tags</span>
                        <div className="flex flex-wrap items-center gap-1">
                            {draft.tags.map(tag => (
                                <span key={tag} className="inline-flex min-w-0 items-center gap-1 rounded-full border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-300">
                                    {tag}
                                    <button type="button" onClick={() => removeTag(tag)} aria-label={`Remove tag ${tag}`} className="app-touch-target flex w-8 items-center justify-center text-zinc-400 hover:text-red-400">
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
                                    if (event.nativeEvent.isComposing) return;
                                    if (event.key === 'Enter' || event.key === ',') {
                                        event.preventDefault();
                                        addTag();
                                    }
                                }}
                                onBlur={addTag}
                                maxLength={MAX_TAG}
                                placeholder={draft.tags.length === 0 ? 'Add a tag' : 'Add another'}
                                data-kb-tag-input
                                className="app-control app-touch-target min-w-0 w-32 px-2 text-xs"
                            />
                        </div>
                    </div>

                    {editorTab === 'write' ? (
                        <label className="flex flex-col gap-1.5">
                            <span className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Content (Markdown)</span>
                            <textarea
                                value={draft.content}
                                onChange={event => setDraft(current => ({ ...current, content: event.target.value }))}
                                maxLength={60_000}
                                rows={16}
                                placeholder={'# Overview\n\nDescribe the problem and the fix.\n\n- Step one\n- Step two\n\n```\ncommand --flag\n```'}
                                data-kb-content
                                className="app-control min-h-[30rem] w-full resize-y px-3 py-2 font-mono text-sm leading-6"
                            />
                            <span className="text-xs text-zinc-400">{wordCount(draft.content)} words · Markdown: headings, lists, code blocks, links, bold and italic.</span>
                        </label>
                    ) : (
                        <div className="app-panel-muted min-h-[30rem] p-3">
                            <Markdown source={draft.content} />
                        </div>
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2">
                        <button type="button" onClick={cancelEdit} disabled={pending === 'save'} className="app-secondary-button app-touch-target">
                            Cancel
                        </button>
                        <button
                            type="button"
                            onClick={() => { void save(); }}
                            disabled={pending === 'save' || draft.title.trim().length === 0}
                            data-requires-write
                            data-kb-save
                            className="app-primary-button app-touch-target"
                        >
                            {pending === 'save' ? 'Saving…' : openId ? 'Save changes' : 'Create article'}
                        </button>
                    </div>
                </fieldset>
            )}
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
        <section className="app-panel flex h-full min-w-0 flex-col gap-3 p-4" style={{ overflowWrap: 'anywhere' }} data-plugin-extension="kb-summary">
            <header className="flex flex-col gap-0.5">
                <p className="text-xs font-semibold uppercase tracking-wide text-zinc-400">Knowledge Base</p>
                <h3 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">Published articles</h3>
            </header>
            {failed ? (
                <p role="alert" className="text-sm text-red-300">The knowledge base is unavailable right now.</p>
            ) : count === null ? (
                <p role="status" className="text-sm leading-5 text-zinc-400" data-kb-summary-loading>Loading…</p>
            ) : (
                <>
                    <p role="status" className="text-sm leading-5 text-zinc-400" data-kb-summary-count={count}>
                        {count === 1 ? '1 published article' : `${count} published articles`} for {who}.
                    </p>
                    {articles.length > 0 ? (
                        <ul className="flex flex-col gap-1" data-kb-summary-recent>
                            {articles.map(article => (
                                <li key={article.id} className="flex items-center justify-between gap-2">
                                    <a
                                        href={articlePath(article.id)}
                                        title={article.title} className="min-w-0 flex-1 truncate text-xs text-zinc-700 hover:text-blue-600 hover:underline dark:text-zinc-300 dark:hover:text-blue-400"
                                    >
                                        • {article.title}
                                    </a>
                                    <span title={article.category} style={{ maxWidth: '40%' }} className="truncate text-xs uppercase tracking-wide text-zinc-400">{article.category}</span>
                                </li>
                            ))}
                        </ul>
                    ) : (
                        <p className="text-xs leading-5 text-zinc-400">No published articles yet.</p>
                    )}
                </>
            )}
            <a href="/p/plugin.kb" className="app-touch-target mt-auto inline-flex items-center self-start text-sm font-medium text-blue-600 underline-offset-2 hover:underline dark:text-blue-400">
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
