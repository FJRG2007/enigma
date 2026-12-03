"use client";

import {
    createVirtualList,
    type VirtualListInstance, type VirtualLoader, type VirtualSnapshot, type VirtualState
} from "@/core/virtual-list";
import {
    useCallback, useEffect, useLayoutEffect, useRef, useState,
    type CSSProperties, type ReactNode
} from "react";

/**
 * A list over data the user can grow without limit - users, projects, orders, messages.
 *
 * ```tsx
 * <VirtualList
 *     load={({ cursor, signal }) => api.users({ cursor, signal })}
 *     getKey={(user) => user.id}
 *     resetKey={filters}
 *     restoreKey={`users?${filters}`}
 *     aria-label="Users"
 * >
 *     {(user) => <UserRow user={user} />}
 * </VirtualList>
 * ```
 *
 * The list scrolls inside its own element, so give it a height (or a flex parent that does).
 * Only the rows in view are in the document, only `maxPages` pages are in memory, and the
 * rest is space of the right height. See `core/virtual-list.ts` for why each window exists.
 */

export interface VirtualListProps<T> {
    load: VirtualLoader<T>;
    getKey: (item: T) => string;
    children: (item: T, index: number) => ReactNode;
    /** px a row is assumed to take until measured. Default 48. Close to the real height means less correction. */
    estimateSize?: number;
    /** px rendered beyond each edge. Default: one viewport. */
    overscan?: number;
    /** Pages held in memory. Default 8. */
    maxPages?: number;
    /**
     * Change it to start again from the first page - the filters, the sort, the search. The
     * list is rebuilt and scrolled to the top, so pass the values that define the set, not
     * an object made fresh every render.
     */
    resetKey?: string;
    /**
     * Remember the position under this key (sessionStorage), so leaving for a record and
     * coming back lands on the same row instead of the top. Include the filters in it.
     */
    restoreKey?: string;
    /** Drawn in the space of a page that is not held while it is fetched again. */
    placeholder?: (size: number) => ReactNode;
    /** Shown when the first page came back with nothing. */
    empty?: ReactNode;
    loadingMore?: ReactNode;
    failed?: (retry: () => void) => ReactNode;
    /** Shown once the last page is in. Nothing by default. */
    end?: ReactNode;
    /** Default "list"; the rows get "listitem" with their position, so a screen reader counts them. */
    role?: string;
    itemRole?: string;
    "aria-label"?: string;
    className?: string;
    style?: CSSProperties;
    /** The state on every change: the count, what is held, whether more is coming. */
    onStateChange?: (state: VirtualState<T>) => void;
}

const STORAGE_PREFIX = "enigma-virtual-list:";

function readSnapshot(key: string | undefined): VirtualSnapshot | null {
    if (!key || typeof sessionStorage === "undefined") return null;
    try {
        const raw = sessionStorage.getItem(STORAGE_PREFIX + key);
        const parsed = raw ? JSON.parse(raw) as VirtualSnapshot : null;
        return parsed && Array.isArray(parsed.pages) && typeof parsed.scrollTop === "number" ? parsed : null;
    } catch {
        // Storage can throw (privacy mode, quota, a value from an older version). A list that
        // starts at the top is the right fallback; a list that fails to render is not.
        return null;
    }
}

function writeSnapshot(key: string | undefined, snapshot: VirtualSnapshot): void {
    if (!key || typeof sessionStorage === "undefined") return;
    try { sessionStorage.setItem(STORAGE_PREFIX + key, JSON.stringify(snapshot)); } catch { /* see readSnapshot */ }
}

export function VirtualList<T>(props: VirtualListProps<T>): ReactNode {
    const {
        children, estimateSize, overscan, maxPages, resetKey, restoreKey, placeholder, empty,
        loadingMore, failed, end, role = "list", itemRole = "listitem", className, style
    } = props;
    const scrollRef = useRef<HTMLDivElement | null>(null);
    const latest = useRef(props);
    latest.current = props;
    const [instance, setInstance] = useState<VirtualListInstance<T> | null>(null);
    const [state, setState] = useState<VirtualState<T> | null>(null);
    const instanceRef = useRef<VirtualListInstance<T> | null>(null);
    /**
     * A restored position waiting for the list to be tall enough to hold it. Set on mount the
     * browser clamps it to 0 - the spacer has no height until the first state renders - so it
     * is applied once the spacer is there, and until then it is the viewport the instance sees.
     */
    const pendingTop = useRef<number | null>(null);
    /**
     * One observer for every row, for the component's lifetime: each row reports its real
     * height keyed by what it draws, to whichever instance is current. Made before any row
     * exists so the first rows are observed like the rest, and each row unobserves itself on
     * the way out - a detached node left observed is held in memory for good.
     */
    const [observer] = useState<ResizeObserver | null>(() => typeof ResizeObserver === "undefined" ? null : new ResizeObserver((entries) => {
        for (const entry of entries) {
            const target = entry.target as HTMLElement;
            const key = target.dataset.key;
            const box = entry.borderBoxSize?.[0];
            const size = box ? box.blockSize : target.getBoundingClientRect().height;
            if (key) instanceRef.current?.measure(key, size);
        }
    }));
    useEffect(() => () => observer?.disconnect(), [observer]);

    /**
     * Built in an effect, not during render: StrictMode runs an effect twice, and an instance
     * made once in render and destroyed by the first cleanup would be dead on the second
     * mount. A new `resetKey` builds a new one, which is what a reset is.
     */
    useLayoutEffect(() => {
        const element = scrollRef.current;
        const restore = readSnapshot(restoreKey);
        const created = createVirtualList<T>({
            load: (request) => latest.current.load(request),
            getKey: (item) => latest.current.getKey(item),
            estimateSize,
            overscan,
            maxPages,
            restore
        });
        instanceRef.current = created;
        setInstance(created);
        const unsubscribe = created.subscribe((next) => {
            setState(next);
            latest.current.onStateChange?.(next);
        });
        pendingTop.current = restore && restore.scrollTop > 0 ? restore.scrollTop : null;
        if (element) {
            element.scrollTop = 0;
            created.setViewport(pendingTop.current ?? 0, element.clientHeight);
        }
        setState(created.state);

        const save = () => writeSnapshot(restoreKey, created.snapshot());
        window.addEventListener("pagehide", save);
        return () => {
            save();
            window.removeEventListener("pagehide", save);
            unsubscribe();
            created.destroy();
            if (instanceRef.current === created) instanceRef.current = null;
        };
        // The options are read once per instance; resetKey and restoreKey define the instance.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [resetKey, restoreKey]);

    // Scroll and resize move the viewport. One update per frame however many events arrive.
    useEffect(() => {
        const element = scrollRef.current;
        if (!element || !instance) return;
        let frame = 0;
        let saveTimer: ReturnType<typeof setTimeout> | null = null;
        const sync = () => {
            frame = 0;
            instance.setViewport(pendingTop.current ?? element.scrollTop, element.clientHeight);
        };
        const onScroll = () => {
            if (!frame) frame = requestAnimationFrame(sync);
            // The position is saved while scrolling too: a tab killed in the background on a
            // phone never fires pagehide.
            if (restoreKey && !saveTimer) saveTimer = setTimeout(() => { saveTimer = null; writeSnapshot(restoreKey, instance.snapshot()); }, 300);
        };
        element.addEventListener("scroll", onScroll, { passive: true });
        const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => { if (!frame) frame = requestAnimationFrame(sync); });
        resize?.observe(element);
        return () => {
            element.removeEventListener("scroll", onScroll);
            resize?.disconnect();
            if (frame) cancelAnimationFrame(frame);
            if (saveTimer) clearTimeout(saveTimer);
        };
    }, [instance, restoreKey]);

    // A height that changed above the viewport is paid back in the same frame, before paint,
    // so the row being read does not move. The browser's own scroll anchoring is off for
    // the list (overflow-anchor below), or the two would correct the same change twice.
    useLayoutEffect(() => {
        const element = scrollRef.current;
        if (!element || !instance) return;
        const delta = instance.takeScrollAdjust();
        if (pendingTop.current !== null) {
            const wanted = pendingTop.current + delta;
            if (element.scrollHeight - element.clientHeight >= wanted) {
                pendingTop.current = null;
                element.scrollTop = wanted;
            } else {
                pendingTop.current = wanted;
            }
            return;
        }
        if (delta) element.scrollTop += delta;
    }, [state, instance]);

    const retry = useCallback(() => instanceRef.current?.retry(), []);
    const current = state;

    return (
        <div
            ref={scrollRef}
            className={className}
            role={role}
            aria-label={props["aria-label"]}
            aria-busy={current ? current.loadingMore || current.rows.some((row) => row.kind === "gap" && row.loading) || undefined : true}
            data-enigma-virtual-list=""
            data-empty={current?.empty ? "" : undefined}
            data-done={current?.done ? "" : undefined}
            style={{ overflowY: "auto", overflowAnchor: "none", position: "relative", ...style }}
        >
            <div data-enigma-virtual-list-inner="" style={{ position: "relative", width: "100%", height: current?.totalSize ?? 0 }}>
                {current?.rows.map((row) => row.kind === "item"
                    ? (
                        <VirtualRow
                            key={row.key}
                            rowKey={row.key}
                            observer={observer}
                            role={itemRole}
                            index={row.index}
                            setSize={current.done ? current.count : -1}
                            offset={row.offset}
                        >
                            {children(row.item, row.index)}
                        </VirtualRow>
                    )
                    : (
                        <div
                            key={row.key}
                            aria-hidden="true"
                            data-enigma-virtual-gap=""
                            data-loading={row.loading ? "" : undefined}
                            data-failed={row.failed ? "" : undefined}
                            style={{ position: "absolute", top: 0, left: 0, width: "100%", height: row.size, transform: `translateY(${row.offset}px)` }}
                        >
                            {placeholder?.(row.size)}
                        </div>
                    ))}
            </div>
            {current?.empty && empty}
            {current?.loadingMore && (loadingMore ?? <p role="status" data-enigma-virtual-status="" data-loading="">Loading...</p>)}
            {current?.failed && (failed ? failed(retry) : (
                <p role="alert" data-enigma-virtual-status="" data-failed="">
                    Could not load more.{" "}
                    <button type="button" data-enigma-virtual-retry="" onClick={retry}>Try again</button>
                </p>
            ))}
            {current?.done && !current.empty && end}
        </div>
    );
}

interface VirtualRowProps {
    rowKey: string;
    observer: ResizeObserver | null;
    role: string;
    index: number;
    setSize: number;
    offset: number;
    children: ReactNode;
}

function VirtualRow({ rowKey, observer, role, index, setSize, offset, children }: VirtualRowProps): ReactNode {
    const ref = useRef<HTMLDivElement | null>(null);
    useLayoutEffect(() => {
        const node = ref.current;
        if (!node || !observer) return;
        observer.observe(node);
        return () => observer.unobserve(node);
    }, [observer]);
    return (
        <div
            ref={ref}
            role={role}
            aria-posinset={index + 1}
            aria-setsize={setSize}
            data-enigma-virtual-row=""
            data-key={rowKey}
            data-index={index}
            style={{ position: "absolute", top: 0, left: 0, width: "100%", transform: `translateY(${offset}px)` }}
        >
            {children}
        </div>
    );
}
