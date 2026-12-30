/**
 * The site map of a run, for the overview page of `enigma testers report`: one card per screen the
 * testers saw (a page, by its address without the query), and the route of each persona
 * through them as a line of its own color and dash, with an arrow at the end of each move.
 *
 * The layout has no randomness: the same run always gives the same picture. Columns count the
 * moves from the start page. In a column, a screen goes near the screens it is linked to, so
 * that fewer lines cross. No line crosses a card: lines run in the gaps between columns and
 * between rows, each move on a track of its own, and each persona keeps the same place in
 * every bundle of lines. On the side of a card, lines that go right use the upper half, lines
 * that go left the lower half.
 *
 * The map needs the address of each screen, which only the run log has (runs/<persona>/log.jsonl).
 */
import type { Run } from "./report";

export interface MapScreen {
  /** What the screen is: origin and path, with the route in the hash when the site keeps it there (#/active). */
  key: string;
  /** What its card shows: the path, with the host for another site. */
  label: string;
  title?: string;
  /** A screenshot of it, relative to the run folder. */
  shot?: string;
  /** The personas who saw it, in the order of the map's personas. */
  personas: string[];
}

export interface MapRoute {
  persona: string;
  /** The name of the saved path, or the report's name for screens after the last save. */
  label: string;
  saved: boolean;
  /** Screen keys in the order the persona saw them; a screen seen several times in a row is there once. */
  screens: string[];
}

export interface SiteMap {
  screens: MapScreen[];
  routes: MapRoute[];
  /** The personas with a route, in the report's order. Their slot picks their color and dash. */
  personas: { id: string; slot: number }[];
  /** The personas that are not on the map, and why. */
  left: { id: string; reason: string }[];
}

type Point = [number, number];

export interface MapLine {
  persona: string;
  from: string;
  to: string;
  points: Point[];
}

export interface MapLayout {
  width: number;
  height: number;
  /** The top left corner of each screen's card, in the order of the screens. */
  cards: { key: string; x: number; y: number; column: number; row: number }[];
  /** One line per move and persona, grouped by move. */
  lines: MapLine[];
  /** The distance between two personas' lines in a bundle. */
  lane: number;
}

export const CARD_W = 232;
export const CARD_H = 64;
const RIGHTWARD = 20; // where lines that go right meet the side of a card
const LEFTWARD = 45; // and lines that go left
const GAP_X = 60;
const GAP_Y = 22;
const PAD_X = 22; // room for the arrow and the turn between a card and the first track
const PAD_Y = 7;
const MARGIN = 14;

// ---------- the screens and the routes, from the run log ----------

/** The screen a page address shows: its origin and path, without the query, without index.html. */
export function screenKey(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return undefined;
  let path = u.pathname.replace(/\/index\.html?$/i, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  // A single-page app keeps its screen in the hash (#/active, #!/cart): there, the hash is the screen
  const hash = /^#!?\//.test(u.hash) ? u.hash : "";
  return `${u.origin}${path}${hash}`;
}

function screenLabel(key: string, origin: string | undefined): string {
  const u = new URL(key);
  let path = `${u.pathname}${u.hash}`;
  try {
    path = decodeURIComponent(path);
  } catch {
    // a malformed escape: keep the address as it is
  }
  return u.origin === origin ? path : `${u.host}${path}`;
}

/** The screens and routes of a run. A persona with no run log has no addresses, so it is left off the map. */
export function buildMap(run: Pick<Run, "site" | "personas">): SiteMap {
  const screens = new Map<string, MapScreen>();
  const routes: MapRoute[] = [];
  const personas: SiteMap["personas"] = [];
  const left: SiteMap["left"] = [];
  for (const p of run.personas) {
    if (!p.log) {
      left.push({ id: p.id, reason: "no run log" });
      continue;
    }
    const before = routes.length;
    for (const path of p.paths) {
      const keys: string[] = [];
      for (const frame of path.frames) {
        const key = frame.url ? screenKey(frame.url) : undefined;
        if (!key) continue;
        let screen = screens.get(key);
        if (!screen) {
          screen = { key, label: key, personas: [] };
          screens.set(key, screen);
        }
        screen.title ??= frame.title;
        screen.shot ??= frame.shot;
        if (!screen.personas.includes(p.id)) screen.personas.push(p.id);
        if (keys[keys.length - 1] !== key) keys.push(key);
      }
      if (keys.length) routes.push({ persona: p.id, label: path.label, saved: path.saved, screens: keys });
    }
    if (routes.length > before) personas.push({ id: p.id, slot: p.slot });
    else left.push({ id: p.id, reason: "no page address in its run log" });
  }
  let origin: string | undefined;
  try {
    origin = new URL(run.site ?? [...screens.keys()][0] ?? "").origin;
  } catch {
    origin = undefined;
  }
  for (const screen of screens.values()) screen.label = screenLabel(screen.key, origin);
  return { screens: [...screens.values()], routes, personas, left };
}

// ---------- the layout ----------

interface Segment {
  vertical: boolean;
  /** The gap: left of column `index` (vertical), or above row `index` (horizontal). */
  index: number;
  /** Where it runs, in half rows or half columns, both ends included. */
  lo: number;
  hi: number;
  /** Whether it starts at the first screen's card, and ends at the second screen's card. */
  first: boolean;
  last: boolean;
  /** Segments of one group share a track: they leave the same card, or go to the same card. */
  group: string;
  track: number;
}

interface Move {
  from: string;
  to: string;
  personas: string[];
  segments: Segment[];
  points: Point[];
}

/** Places the cards and draws the lines. Pure: the same map gives the same layout. */
export function layoutMap(map: SiteMap): MapLayout {
  // The moves: two screens one after the other in a route, with the personas who made that move
  const moves: Move[] = [];
  const byPair = new Map<string, Move>();
  for (const route of map.routes) {
    for (let i = 1; i < route.screens.length; i++) {
      const from = route.screens[i - 1] as string;
      const to = route.screens[i] as string;
      let move = byPair.get(`${from}\n${to}`);
      if (!move) {
        move = { from, to, personas: [], segments: [], points: [] };
        byPair.set(`${from}\n${to}`, move);
        moves.push(move);
      }
      if (!move.personas.includes(route.persona)) move.personas.push(route.persona);
    }
  }

  // Columns: the fewest moves from a screen a route starts on
  const column = new Map<string, number>();
  const queue: string[] = [];
  for (const route of map.routes) {
    const first = route.screens[0];
    if (first !== undefined && !column.has(first)) {
      column.set(first, 0);
      queue.push(first);
    }
  }
  for (let i = 0; i < queue.length; i++) {
    const from = queue[i] as string;
    for (const move of moves) {
      if (move.from === from && !column.has(move.to)) {
        column.set(move.to, (column.get(from) as number) + 1);
        queue.push(move.to);
      }
    }
  }
  const columns: string[][] = [];
  for (const screen of map.screens) {
    const c = column.get(screen.key) ?? 0;
    column.set(screen.key, c);
    while (columns.length <= c) columns.push([]);
    (columns[c] as string[]).push(screen.key);
  }
  if (!columns.length) columns.push([]);

  // Rows: each screen near the screens it is linked to in the next column to the left, then to
  // the right (a few sweeps of the barycentre method); ties keep the order of first visit
  const links = new Map<string, string[]>();
  for (const move of moves) {
    links.set(move.from, [...(links.get(move.from) ?? []), move.to]);
    links.set(move.to, [...(links.get(move.to) ?? []), move.from]);
  }
  const row = new Map<string, number>();
  columns.forEach((keys) => keys.forEach((key, r) => row.set(key, r)));
  for (const rightward of [true, false, true, false]) {
    const order = columns.map((_, c) => c).filter((c) => (rightward ? c > 0 : c < columns.length - 1));
    if (!rightward) order.reverse();
    for (const c of order) {
      const side = rightward ? c - 1 : c + 1;
      const placed = (columns[c] as string[]).map((key, r) => {
        const near = (links.get(key) ?? []).filter((k) => column.get(k) === side).map((k) => row.get(k) as number);
        return { key, r, at: near.length ? near.reduce((a, b) => a + b, 0) / near.length : r };
      });
      placed.sort((a, b) => a.at - b.at || a.r - b.r);
      columns[c] = placed.map((p) => p.key);
      placed.forEach((p, r) => row.set(p.key, r));
    }
  }

  // Routing, in half rows and half columns: row r is at 2r + 1, the gap above it at 2r
  const port = (r: number): number => 2 * r + 1;
  const free = (from: number, to: number, r: number): boolean => columns.slice(from, to).every((keys) => keys.length <= r);
  for (const move of moves) {
    const ca = column.get(move.from) as number;
    const cb = column.get(move.to) as number;
    const ra = row.get(move.from) as number;
    const rb = row.get(move.to) as number;
    const add = (vertical: boolean, index: number, from: number, to: number, first: boolean, last: boolean): void => {
      move.segments.push({ vertical, index, lo: Math.min(from, to), hi: Math.max(from, to), first, last, group: "", track: 0 });
    };
    if (ca === cb) {
      add(true, ca + 1, port(ra), port(rb), true, true); // a hook in the gap right of the column
      continue;
    }
    const near = cb > ca ? ca + 1 : ca; // the gap beside the first screen, on the way
    const far = cb > ca ? cb : cb + 1; // the gap beside the second screen
    if (ra === rb && (near === far || free(Math.min(ca, cb) + 1, Math.max(ca, cb), ra))) continue; // a straight line
    if (near === far) {
      add(true, near, port(ra), port(rb), true, true);
      continue;
    }
    const k = rb > ra ? ra + 1 : ra; // along the gap between the two rows, or above the row
    add(true, near, port(ra), 2 * k, true, false);
    add(false, k, 2 * near, 2 * far, false, false);
    add(true, far, 2 * k, port(rb), false, true);
  }

  // Tracks. The moves that leave one card share a track, like the branches of a tree, and so do
  // the moves that go to one card; a move that does both joins the bigger group. In each gap,
  // a group takes the first track free along its whole length.
  const gaps = new Map<string, { move: Move; s: Segment }[]>();
  for (const move of moves) {
    for (const s of move.segments) {
      const id = `${s.vertical ? "v" : "h"}${s.index}`;
      gaps.set(id, [...(gaps.get(id) ?? []), { move, s }]);
    }
  }
  const tracks = new Map<string, number>();
  for (const [id, list] of gaps) {
    const leaving = (key: string): number => list.filter((x) => x.s.first && x.move.from === key).length;
    const arriving = (key: string): number => list.filter((x) => x.s.last && x.move.to === key).length;
    for (const { move, s } of list) {
      const out = leaving(move.from);
      const into = arriving(move.to);
      const rightward = (column.get(move.to) as number) >= (column.get(move.from) as number);
      if (s.first && (!s.last || out > into || (out === into && rightward))) s.group = `from ${move.from}`;
      else s.group = `to ${move.to}`;
    }
    const groups = new Map<string, Segment[]>();
    for (const { s } of list) groups.set(s.group, [...(groups.get(s.group) ?? []), s]);
    const spans = [...groups.values()].map((segments) => ({ segments, lo: Math.min(...segments.map((s) => s.lo)), hi: Math.max(...segments.map((s) => s.hi)) }));
    const ends: number[] = [];
    for (const span of spans.sort((a, b) => a.lo - b.lo || a.hi - b.hi)) {
      let t = ends.findIndex((end) => end < span.lo);
      if (t < 0) t = ends.push(span.hi) - 1;
      else ends[t] = span.hi;
      for (const s of span.segments) s.track = t;
    }
    tracks.set(id, ends.length);
  }

  // Sizes: a gap is as wide as its tracks need
  const P = map.personas.length;
  const lane = Math.min(4.5, Math.max(2.75, 18 / Math.max(1, P - 1)));
  const bundle = (P - 1) * lane + 10;
  const C = columns.length;
  const R = Math.max(1, ...columns.map((keys) => keys.length));
  const vTracks = (i: number): number => tracks.get(`v${i}`) ?? 0;
  const hTracks = (k: number): number => tracks.get(`h${k}`) ?? 0;
  const vWidth = (i: number): number => (vTracks(i) ? Math.max(GAP_X, vTracks(i) * bundle + 2 * PAD_X) : i === 0 || i === C ? MARGIN : GAP_X);
  const hHeight = (k: number): number => (hTracks(k) ? Math.max(GAP_Y, hTracks(k) * bundle + 2 * PAD_Y) : k === 0 || k === R ? MARGIN : GAP_Y);
  const gapX: number[] = [];
  const colX: number[] = [];
  let x = 0;
  for (let i = 0; i <= C; i++) {
    gapX.push(x);
    x += vWidth(i);
    if (i < C) {
      colX.push(x);
      x += CARD_W;
    }
  }
  const gapY: number[] = [];
  const rowY: number[] = [];
  let y = 0;
  for (let k = 0; k <= R; k++) {
    gapY.push(y);
    y += hHeight(k);
    if (k < R) {
      rowY.push(y);
      y += CARD_H;
    }
  }
  const trackX = (s: Segment): number => (gapX[s.index] as number) + (vWidth(s.index) - vTracks(s.index) * bundle) / 2 + (s.track + 0.5) * bundle;
  const trackY = (s: Segment): number => (gapY[s.index] as number) + (hHeight(s.index) - hTracks(s.index) * bundle) / 2 + (s.track + 0.5) * bundle;

  // The middle line of each move's bundle
  for (const move of moves) {
    const ca = column.get(move.from) as number;
    const cb = column.get(move.to) as number;
    const ra = row.get(move.from) as number;
    const rb = row.get(move.to) as number;
    const right = cb >= ca; // forward, or a hook in the same column: it leaves on the right
    const start: Point = [(colX[ca] as number) + (right ? CARD_W : 0), (rowY[ra] as number) + (right ? RIGHTWARD : LEFTWARD)];
    const endY = (rowY[rb] as number) + (cb > ca ? RIGHTWARD : LEFTWARD);
    const points: Point[] = [start];
    move.segments.forEach((s, j) => {
      if (!s.vertical) return;
      const next = move.segments[j + 1];
      const sx = trackX(s);
      points.push([sx, (points[points.length - 1] as Point)[1]], [sx, next ? trackY(next) : endY]);
    });
    points.push([(colX[cb] as number) + (cb > ca ? 0 : CARD_W), endY]);
    move.points = simplify(points);
  }

  // Each persona's line: the middle line moved aside by the persona's place in the bundle
  const lines: MapLine[] = [];
  for (const move of moves) {
    map.personas.forEach((p, m) => {
      if (move.personas.includes(p.id)) lines.push({ persona: p.id, from: move.from, to: move.to, points: aside(move.points, (m - (P - 1) / 2) * lane) });
    });
  }
  return {
    width: x,
    height: y,
    cards: map.screens.map((s) => {
      const c = column.get(s.key) as number;
      const r = row.get(s.key) as number;
      return { key: s.key, x: colX[c] as number, y: rowY[r] as number, column: c, row: r };
    }),
    lines,
    lane,
  };
}

/** The points of a line made of horizontal and vertical parts, without repeated points or points in the middle of a straight part. */
function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && last[0] === p[0] && last[1] === p[1]) continue;
    const before = out[out.length - 2];
    if (before && last && ((before[0] === last[0] && last[0] === p[0]) || (before[1] === last[1] && last[1] === p[1]))) out.pop();
    out.push(p);
  }
  return out;
}

/**
 * The line moved `by` to the left of the way it goes: lines moved by different amounts stay
 * side by side and never cross, also in the turns.
 */
function aside(points: Point[], by: number): Point[] {
  const left = (a: Point, b: Point): Point => [Math.sign(b[1] - a[1]), -Math.sign(b[0] - a[0])];
  return points.map((p, i) => {
    const before = i > 0 ? left(points[i - 1] as Point, p) : undefined;
    const after = i < points.length - 1 ? left(p, points[i + 1] as Point) : undefined;
    // in a turn, the corner of the two moved parts
    const n = before && after ? (before[0] === after[0] && before[1] === after[1] ? before : [before[0] + after[0], before[1] + after[1]]) : (before ?? after ?? [0, 0]);
    return [p[0] + n[0] * by, p[1] + n[1] * by];
  });
}

// ---------- drawing ----------

/** The dash of each persona's line, in the same fixed order as the colors: color is never the only way to tell them apart. */
const DASHES: { dash?: string; cap: "butt" | "round"; name: string }[] = [
  { cap: "round", name: "solid line" },
  { dash: "8 4", cap: "butt", name: "dashes" },
  { dash: "0.1 4.6", cap: "round", name: "dots" },
  { dash: "10 3.5 2 3.5", cap: "butt", name: "dash and dot" },
  { dash: "4 3.5", cap: "butt", name: "short dashes" },
  { dash: "10 3.5 2 3.5 2 3.5", cap: "butt", name: "dash and two dots" },
  { dash: "16 4 5 4", cap: "butt", name: "long and short dashes" },
  { dash: "2 2.5", cap: "butt", name: "fine dashes" },
];

export const lineStyle = (slot: number): { cls: string; dash?: string; cap: "butt" | "round"; name: string } => ({
  cls: slot < 8 ? `p${slot + 1}` : "px",
  ...(DASHES[slot % DASHES.length] as (typeof DASHES)[number]),
});

const esc = (value: unknown): string =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const num = (v: number): string => String(Math.round(v * 10) / 10);

/** A path through the points, with round turns. */
function pathData(points: Point[], radius = 6): string {
  const length = (a: Point, b: Point): number => Math.abs(b[0] - a[0]) + Math.abs(b[1] - a[1]);
  return points
    .map((p, i) => {
      const before = points[i - 1];
      const after = points[i + 1];
      if (!before) return `M${num(p[0])} ${num(p[1])}`;
      if (!after) return `L${num(p[0])} ${num(p[1])}`;
      const r = Math.min(radius, length(before, p) / 2, length(p, after) / 2);
      const inX = p[0] - Math.sign(p[0] - before[0]) * r;
      const inY = p[1] - Math.sign(p[1] - before[1]) * r;
      const outX = p[0] + Math.sign(after[0] - p[0]) * r;
      const outY = p[1] + Math.sign(after[1] - p[1]) * r;
      return `L${num(inX)} ${num(inY)} Q${num(p[0])} ${num(p[1])} ${num(outX)} ${num(outY)}`;
    })
    .join(" ");
}

/** The line ends where its arrow starts, so that the arrow's tip touches the card. */
function shorten(points: Point[], by: number): Point[] {
  const out = points.map((p): Point => [p[0], p[1]]);
  const end = out[out.length - 1];
  const before = out[out.length - 2];
  if (!end || !before) return out;
  const length = Math.abs(end[0] - before[0]) + Math.abs(end[1] - before[1]);
  if (length <= by + 1) return out;
  end[0] -= Math.sign(end[0] - before[0]) * by;
  end[1] -= Math.sign(end[1] - before[1]) * by;
  return out;
}

/** A short sample of a persona's line, for a legend. */
export function lineSample(slot: number): string {
  const s = lineStyle(slot);
  return `<svg class="sample ${s.cls}" width="46" height="12" viewBox="0 0 46 12" aria-hidden="true" focusable="false"><path class="line" d="M2 6 H37" stroke-width="2.4"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""} stroke-linecap="${s.cap}"/><path class="tip" d="M37 1.5 L45 6 L37 10.5 Z"/></svg>`;
}

/** How many characters of a text fit in a width, roughly, at the map's font sizes. */
const fit = (text: string, chars: number, keep: "start" | "end"): string =>
  text.length <= chars ? text : keep === "end" ? `…${text.slice(text.length - chars + 1)}` : `${text.slice(0, chars - 1)}…`;

/** The shortest start of each persona's name that no other name on the map starts with. */
function shortNames(ids: string[]): Map<string, string> {
  return new Map(
    ids.map((id) => {
      let n = 1;
      while (n < id.length && ids.some((other) => other !== id && other.startsWith(id.slice(0, n)))) n++;
      return [id, id.slice(0, n)];
    }),
  );
}

/**
 * The map as inline SVG. `link` gives the address of a file of the run folder from the page,
 * ready for an attribute. Every text is escaped: it comes from the site under test.
 */
export function mapSvg(map: SiteMap, layout: MapLayout, link: (file: string) => string): string {
  const slots = new Map(map.personas.map((p) => [p.id, p.slot]));
  const style = (id: string): ReturnType<typeof lineStyle> => lineStyle(slots.get(id) ?? 8);
  const label = new Map(map.screens.map((s) => [s.key, s.label]));
  const stroke = layout.lane < 3.5 ? 2 : 2.4;
  const halo = Math.max(stroke + 1, 2 * (layout.lane - stroke / 2 - 0.25));
  const arrow = Math.min(7.5, layout.lane * 1.7 + 1);
  const markers = map.personas.map(
    (p) =>
      `<marker id="map-arrow-${p.slot}" class="${style(p.id).cls}" viewBox="0 0 10 10" refX="0" refY="5" markerWidth="${num(arrow)}" markerHeight="${num(arrow)}" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0.5 L10 5 L0 9.5 Z"/></marker>`,
  );

  // Move by move: the halos first, then the lines, so that a later move cuts a gap where it crosses an earlier one
  const moves: string[] = [];
  for (let i = 0; i < layout.lines.length; ) {
    const first = layout.lines[i] as MapLine;
    const group: MapLine[] = [];
    while (i < layout.lines.length && (layout.lines[i] as MapLine).from === first.from && (layout.lines[i] as MapLine).to === first.to) group.push(layout.lines[i++] as MapLine);
    const from = label.get(first.from) ?? first.from;
    const to = label.get(first.to) ?? first.to;
    const shapes = group.map((l) => pathData(shorten(l.points, arrow)));
    moves.push(
      `<g class="move" data-from="${esc(from)}" data-to="${esc(to)}">${shapes.map((d) => `<path class="halo" d="${d}" stroke-width="${num(halo)}"/>`).join("")}${group
        .map((l, j) => {
          const s = style(l.persona);
          return `<path class="line ${s.cls}" d="${shapes[j]}" stroke-width="${stroke}"${s.dash ? ` stroke-dasharray="${s.dash}"` : ""} stroke-linecap="${s.cap}" marker-end="url(#map-arrow-${slots.get(l.persona) ?? 8})" data-persona="${esc(l.persona)}"><title>${esc(`${l.persona}: ${from} to ${to}`)}</title></path>`;
        })
        .join("")}</g>`,
    );
  }

  const short = shortNames(map.personas.map((p) => p.id));
  const room = CARD_W - 68 - 8;
  const cards = layout.cards.map((c, i) => {
    const s = map.screens[i];
    if (!s) return "";
    // the personas who saw it: their names if they fit, else the shortest start of each
    const width = (names: string[]): number => names.reduce((w, n) => w + 16 + n.length * 6, 0);
    let names = s.personas.map((id) => id);
    if (width(names) > room) names = s.personas.map((id) => short.get(id) ?? id);
    let shown = names.length;
    while (shown > 0 && width(names.slice(0, shown)) + (shown < names.length ? 24 : 0) > room) shown--;
    let tx = 68;
    const tags = names.slice(0, shown).map((n, j) => {
      const tag = `<g class="tag ${style(s.personas[j] as string).cls}"><circle cx="${tx + 3.5}" cy="51.5" r="3.5"/><text x="${tx + 10}" y="55">${esc(n)}</text></g>`;
      tx += 16 + n.length * 6;
      return tag;
    });
    if (shown < names.length) tags.push(`<text class="more" x="${tx}" y="55">+${names.length - shown}</text>`);
    const seen = `Seen by ${s.personas.join(", ")}`;
    const image = s.shot
      ? `<clipPath id="map-clip-${i}"><rect x="6" y="6" width="52" height="52" rx="6"/></clipPath><image href="${link(s.shot)}" x="6" y="6" width="52" height="52" preserveAspectRatio="xMidYMin slice" clip-path="url(#map-clip-${i})"/><rect class="thumb" x="6.5" y="6.5" width="51" height="51" rx="6"/>`
      : `<rect class="noshot" x="6.5" y="6.5" width="51" height="51" rx="6"/>`;
    return `<g class="screen" transform="translate(${num(c.x)} ${num(c.y)})" data-screen="${esc(s.label)}"><title>${esc(`${s.label}${s.title ? `: ${s.title}` : ""}. ${seen}.`)}</title><rect class="screen-card" width="${CARD_W}" height="${CARD_H}" rx="10"/>${image}<text class="screen-path" x="68" y="23">${esc(fit(s.label, 21, "end"))}</text>${
      s.title ? `<text class="screen-title" x="68" y="39">${esc(fit(s.title, 25, "start"))}</text>` : ""
    }${tags.join("")}</g>`;
  });

  const title = `Site map: ${map.screens.length} ${map.screens.length === 1 ? "screen" : "screens"}, and the routes of ${map.personas.map((p) => p.id).join(", ")}`;
  return `<svg class="sitemap" viewBox="0 0 ${num(layout.width)} ${num(layout.height)}" width="${num(layout.width)}" height="${num(layout.height)}" role="img" aria-labelledby="map-title map-desc">
<title id="map-title">${esc(title)}</title>
<desc id="map-desc">Each card is a screen of the site, by its address without the query. Each line is the route of one persona, in its color and dash, with an arrow at the end of each move. The table after the map gives each route in words.</desc>
<defs>${markers.join("")}</defs>
${moves.join("\n")}
${cards.join("\n")}
</svg>`;
}
