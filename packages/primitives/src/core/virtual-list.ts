/**
 * A list over data that grows without limit, held to a fixed cost.
 *
 * Three windows, each bounded whatever the size of the set:
 *
 * - The DOM: only the rows inside the viewport plus `overscan` are returned to render. A row
 *   is 15-30 nodes, Lighthouse warns past ~800 in a page, so a list of a few hundred rendered
 *   rows is already the heaviest thing on the screen - and it is re-styled on every frame.
 * - The memory: only `maxPages` pages of items are held. A feed scrolled for an hour holds
 *   tens of thousands of records otherwise, and the tab dies on a phone. A dropped page keeps
 *   its cursor, its row count and its measured height - a few numbers - so the scrollbar
 *   does not shrink and the position does not jump, and it is fetched again by that cursor
 *   when the user scrolls back to it.
 * - The network: pages arrive by cursor (keyset paging on the server), one request per page,
 *   only when the viewport nears them.
 *
 * Heights are measured, not assumed: a row starts at `estimateSize` and reports its real
 * height once drawn. A change ABOVE the viewport is returned as a scroll adjustment the
 * renderer applies in the same frame, so the row under the reader stays where it is - the
 * jump every hand-rolled variable-height list has.
 *
 * Nothing here touches the DOM; the React adapter draws and measures.
 */

/** One page from the server. `next` is the cursor for the page after it, or null at the end. */
export interface VirtualPage<T> {
    items: T[];
    next: string | null;
}

export interface VirtualLoadRequest {
    /** Null for the first page. */
    cursor: string | null;
    signal: AbortSignal;
}

export type VirtualLoader<T> = (request: VirtualLoadRequest) => Promise<VirtualPage<T>>;

/** What `snapshot()` returns and `restore` takes: enough to rebuild the scroll position, no items. */
export interface VirtualSnapshot {
    pages: { cursor: string | null; next: string | null; count: number; size: number; }[];
    scrollTop: number;
    done: boolean;
    /**
     * The row at the top of the viewport and how far into it the viewport starts. A pixel
     * position alone lands a row off once the rows above are laid out at estimated heights
     * again; the key puts the reader back on the row they left.
     */
    anchor?: { key: string; delta: number; } | null;
}

export interface VirtualListOptions<T> {
    load: VirtualLoader<T>;
    /** A stable key per item, unique in the whole list - what a measured height is filed under. */
    getKey: (item: T) => string;
    /** px a row is assumed to take until it is measured. Default 48. */
    estimateSize?: number;
    /** px rendered beyond each edge of the viewport. Default: one viewport. */
    overscan?: number;
    /** Pages of items held in memory at once. Default 8. */
    maxPages?: number;
    /** A snapshot taken earlier: the list comes back at the same place, fetching only the pages in view. */
    restore?: VirtualSnapshot | null;
    onChange?: (state: VirtualState<T>) => void;
}

export type VirtualRow<T> =
    | { kind: "item"; key: string; item: T; index: number; offset: number; size: number; }
    /** Space for a page that is not held: dropped, or on its way. */
    | { kind: "gap"; key: string; page: number; offset: number; size: number; loading: boolean; failed: boolean; };

export interface VirtualState<T> {
    /** What to render, in order. Each row is positioned at `offset` px from the top of the list. */
    rows: VirtualRow<T>[];
    /** px the whole list takes, held pages measured and dropped pages remembered. */
    totalSize: number;
    /** The page after the last one is on its way. */
    loadingMore: boolean;
    /** A page failed to load; `retry()` asks again. */
    failed: boolean;
    /** The server has no more pages. */
    done: boolean;
    /** Done, and there was nothing at all. */
    empty: boolean;
    /** Rows known so far, held or not. */
    count: number;
    /** Items held in memory right now - bounded by `maxPages`. */
    heldItems: number;
    heldPages: number;
}

export interface VirtualListInstance<T> {
    readonly state: VirtualState<T>;
    /** Where the viewport is. Call on mount, on scroll and on resize. */
    setViewport(scrollTop: number, height: number): void;
    /** A row's real height, once drawn. */
    measure(key: string, size: number): void;
    /**
     * px the renderer must add to its scrollTop now, so the row being read stays put after a
     * height above it changed. Returns 0 when there is nothing to do, and resets on read.
     */
    takeScrollAdjust(): number;
    retry(): void;
    /** Drop everything and start again from the first page - a new filter or sort. */
    reset(): void;
    snapshot(): VirtualSnapshot;
    subscribe(listener: (state: VirtualState<T>) => void): () => void;
    destroy(): void;
}

interface Page<T> {
    cursor: string | null;
    next: string | null;
    /** Null when not held. */
    items: T[] | null;
    count: number;
    /** Remembered px while not held; recomputed from the rows while held. */
    size: number;
    /** What an unmeasured row of this page counts as. Set from the remembered size on a refetch. */
    estimate: number | null;
    status: "idle" | "loading" | "failed";
    controller: AbortController | null;
    /** Whether the page has ever arrived. A page that never did has no size to remember. */
    known: boolean;
}

const ESTIMATE = 48;
const MAX_PAGES = 8;

export function createVirtualList<T>(options: VirtualListOptions<T>): VirtualListInstance<T> {
    const opts = options;
    const estimate = Math.max(1, opts.estimateSize ?? ESTIMATE);
    const maxPages = Math.max(2, Math.floor(opts.maxPages ?? MAX_PAGES));
    const listeners = new Set<(state: VirtualState<T>) => void>();
    const sizes = new Map<string, number>();
    /** Offset and size of every held row in the last layout, to tell whether a change is above the viewport. */
    let placed = new Map<string, { offset: number; size: number; }>();
    let pages: Page<T>[] = [];
    let done = false;
    let scrollTop = 0;
    let height = 0;
    let adjust = 0;
    let destroyed = false;
    let state: VirtualState<T> = emptyState();
    /** A restored anchor, aligned once its row is laid out, then forgotten. */
    let anchor: { key: string; delta: number; } | null = null;

    if (opts.restore && Array.isArray(opts.restore.pages)) {
        pages = opts.restore.pages.map((page) => ({
            cursor: page.cursor, next: page.next, items: null, count: page.count, size: page.size,
            estimate: null, status: "idle", controller: null, known: true
        }));
        done = Boolean(opts.restore.done);
        scrollTop = Math.max(0, opts.restore.scrollTop || 0);
        anchor = opts.restore.anchor && typeof opts.restore.anchor.key === "string" ? opts.restore.anchor : null;
    }

    function emptyState(): VirtualState<T> {
        return { rows: [], totalSize: 0, loadingMore: false, failed: false, done: false, empty: false, count: 0, heldItems: 0, heldPages: 0 };
    }

    function rowSize(page: Page<T>, item: T): number {
        return sizes.get(opts.getKey(item)) ?? page.estimate ?? estimate;
    }

    function overscan(): number {
        return Math.max(0, opts.overscan ?? Math.max(height, 200));
    }

    /** The page whose span holds `position`, by the sizes as they stand. */
    function pageAt(position: number): number {
        let offset = 0;
        for (let index = 0; index < pages.length; index++) {
            const page = pages[index]!;
            const size = page.items ? page.items.reduce((sum, item) => sum + rowSize(page, item), 0) : page.size;
            if (position < offset + size) return index;
            offset += size;
        }
        return Math.max(0, pages.length - 1);
    }

    function fetchPage(index: number): void {
        const page = pages[index];
        if (!page || page.status === "loading" || destroyed) return;
        const controller = new AbortController();
        page.controller = controller;
        page.status = "loading";
        opts.load({ cursor: page.cursor, signal: controller.signal }).then((result) => {
            if (controller.signal.aborted || destroyed || page.controller !== controller) return;
            page.controller = null;
            page.status = "idle";
            const items = Array.isArray(result?.items) ? result.items : [];
            // A page fetched again after being dropped is laid out at the height it was
            // remembered at, until its rows are measured: the total does not move, so nothing
            // below it jumps on arrival.
            page.estimate = page.known && items.length > 0 ? page.size / items.length : null;
            page.items = items;
            page.count = items.length;
            page.next = result?.next ?? null;
            page.known = true;
            if (index === pages.length - 1) done = page.next === null;
            update();
        }, () => {
            if (controller.signal.aborted || destroyed || page.controller !== controller) return;
            page.controller = null;
            page.status = "failed";
            update();
        });
    }

    /** Let go of a page's items, keeping what it takes to put it back. */
    function drop(page: Page<T>): void {
        if (page.items) {
            page.size = page.items.reduce((sum, item) => sum + rowSize(page, item), 0);
            for (const item of page.items) sizes.delete(opts.getKey(item));
        }
        page.controller?.abort();
        page.controller = null;
        if (page.status === "loading") page.status = "idle";
        page.items = null;
        page.estimate = null;
    }

    function layout(): void {
        const top = scrollTop - overscan();
        const bottom = scrollTop + height + overscan();
        const rows: VirtualRow<T>[] = [];
        const nextPlaced = new Map<string, { offset: number; size: number; }>();
        let offset = 0;
        let count = 0;
        let heldItems = 0;
        let heldPages = 0;
        let failed = false;

        for (let index = 0; index < pages.length; index++) {
            const page = pages[index]!;
            if (page.status === "failed") failed = true;
            if (page.items) {
                heldPages++;
                heldItems += page.items.length;
                let pageSize = 0;
                for (let row = 0; row < page.items.length; row++) {
                    const item = page.items[row]!;
                    const key = opts.getKey(item);
                    const size = rowSize(page, item);
                    nextPlaced.set(key, { offset, size });
                    if (offset + size > top && offset < bottom) rows.push({ kind: "item", key, item, index: count + row, offset, size });
                    offset += size;
                    pageSize += size;
                }
                page.size = pageSize;
            } else if (page.known) {
                if (offset + page.size > top && offset < bottom) {
                    rows.push({ kind: "gap", key: `gap-${index}`, page: index, offset, size: page.size, loading: page.status === "loading", failed: page.status === "failed" });
                }
                offset += page.size;
            }
            count += page.count;
        }

        placed = nextPlaced;
        if (anchor) {
            const row = placed.get(anchor.key);
            if (row) {
                adjust += row.offset + anchor.delta - scrollTop;
                anchor = null;
            }
        }
        const last = pages[pages.length - 1];
        state = {
            rows,
            totalSize: offset,
            loadingMore: Boolean(last && !last.known && last.status === "loading"),
            failed,
            done,
            empty: done && count === 0 && pages.every((page) => page.known),
            count,
            heldItems,
            heldPages
        };
    }

    /** Bring the held pages and the requests in line with where the viewport is. */
    function reconcile(): void {
        if (destroyed || height <= 0) return;
        if (pages.length === 0 && !done) {
            pages.push({ cursor: null, next: null, items: null, count: 0, size: 0, estimate: null, status: "idle", controller: null, known: false });
        }

        layout();

        // Keep a window of pages around the one under the viewport, drop the rest.
        const anchor = pageAt(scrollTop + height / 2);
        const before = Math.floor((maxPages - 1) / 2);
        let from = Math.max(0, anchor - before);
        const to = Math.min(pages.length - 1, from + maxPages - 1);
        from = Math.max(0, to - maxPages + 1);
        for (let index = 0; index < pages.length; index++) {
            if ((index < from || index > to) && (pages[index]!.items || pages[index]!.status === "loading")) drop(pages[index]!);
        }

        // Fetch what the viewport reaches: a dropped page in view, or the first page.
        const top = scrollTop - overscan();
        const bottom = scrollTop + height + overscan();
        let offset = 0;
        for (let index = 0; index < pages.length; index++) {
            const page = pages[index]!;
            const size = page.items ? page.size : page.known ? page.size : 0;
            const inView = offset + Math.max(size, 1) > top && offset < bottom;
            if (!page.items && page.status === "idle" && inView && index >= from && index <= to) fetchPage(index);
            offset += size;
        }

        // The end is near and there is more: ask for the page after the last one.
        const last = pages[pages.length - 1];
        if (last && last.items && last.next !== null && !done && offset - bottom <= 0) {
            pages.push({ cursor: last.next, next: null, items: null, count: 0, size: 0, estimate: null, status: "idle", controller: null, known: false });
            fetchPage(pages.length - 1);
        }

        layout();
    }

    function emit(): void {
        opts.onChange?.(state);
        for (const listener of listeners) listener(state);
    }

    function update(): void {
        reconcile();
        emit();
    }

    return {
        get state() { return state; },

        setViewport(nextTop: number, nextHeight: number) {
            if (destroyed) return;
            const top = Math.max(0, nextTop);
            if (top === scrollTop && nextHeight === height) return;
            scrollTop = top;
            height = Math.max(0, nextHeight);
            update();
        },

        measure(key: string, size: number) {
            if (destroyed || !(size > 0)) return;
            const where = placed.get(key);
            const previous = sizes.get(key) ?? where?.size;
            if (previous === size) return;
            sizes.set(key, size);
            // Above the viewport, a row that grew pushes the one being read down: hand the
            // difference back so the renderer scrolls by it in the same frame.
            if (where && previous !== undefined && where.offset + where.size <= scrollTop) adjust += size - previous;
            layout();
            emit();
        },

        takeScrollAdjust() {
            const value = adjust;
            adjust = 0;
            if (value !== 0) scrollTop = Math.max(0, scrollTop + value);
            return value;
        },

        retry() {
            if (destroyed) return;
            for (const page of pages) if (page.status === "failed") page.status = "idle";
            update();
        },

        reset() {
            if (destroyed) return;
            for (const page of pages) page.controller?.abort();
            pages = [];
            sizes.clear();
            placed = new Map();
            done = false;
            adjust = 0;
            scrollTop = 0;
            state = emptyState();
            update();
        },

        snapshot() {
            layout();
            let top: { key: string; delta: number; } | null = null;
            for (const [key, row] of placed) {
                if (row.offset + row.size > scrollTop) { top = { key, delta: scrollTop - row.offset }; break; }
            }
            return {
                anchor: top,
                pages: pages.filter((page) => page.known).map((page) => ({ cursor: page.cursor, next: page.next, count: page.count, size: page.size })),
                scrollTop,
                done
            };
        },

        subscribe(listener) {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },

        destroy() {
            destroyed = true;
            for (const page of pages) page.controller?.abort();
            listeners.clear();
        }
    };
}
