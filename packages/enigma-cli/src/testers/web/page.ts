// @ts-nocheck - runs inside the page, as source text: untyped on purpose.
// Functions that run inside the page under test (passed to page.evaluate). Plain JavaScript,
// no import and no closure: Playwright sends each one as source text.

/**
 * The elements a person can see on the screen now, numbered in page order: controls they can
 * use and text they can read. Covered or off-screen elements are left out. The numbered
 * elements are kept in window.__enigmaTester so that a command can name one by its number.
 *
 * The elements of an iframe of the same origin are listed where the iframe is, with their place
 * on the screen. An iframe of another origin cannot be read from here: it is only noted.
 */
export function listElements() {
  const CONTROL =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=switch],[role=menuitem],[role=option],[role=combobox],[role=slider],[contenteditable=""],[contenteditable=true]';
  const TEXT = 'h1,h2,h3,h4,h5,h6,p,li,td,th,dt,dd,figcaption,blockquote,legend,label,span,strong,em,b,small,div,output,img[alt],[role=alert],[role=status]';
  const ownText = (el) => el.tagName === 'IMG' || Array.from(el.childNodes).some((n) => n.nodeType === 3 && n.textContent.trim());
  // As Playwright compares texts and names: zero-width spaces and soft hyphens removed (a heading's
  // anchor is often a zero-width space), spaces and line breaks as one space
  const clean = (s) => (s || '').replace(/[\u200b\u00ad]/g, '').replace(/\s+/g, ' ').trim();
  const roleOf = (el) => {
    const explicit = el.getAttribute('role');
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (tag === 'A') return 'link';
    if (tag === 'BUTTON') return 'button';
    if (tag === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (tag === 'TEXTAREA') return 'textbox';
    if (/^H[1-6]$/.test(tag)) return 'heading';
    if (tag === 'IMG') return 'img';
    if (tag === 'INPUT') {
      // A file field is a button that opens the file picker, for browsers and for Playwright
      if (/^(button|submit|reset|image|file)$/.test(type)) return 'button';
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (type === 'range') return 'slider';
      if (type === 'number') return 'spinbutton';
      if (type === 'search') return 'searchbox';
      if (/^(text|email|tel|url|password)$/.test(type)) return type === 'password' ? '' : 'textbox';
    }
    return '';
  };
  const labelOf = (el) => (el.labels && el.labels.length ? clean(el.labels[0].innerText) : '');
  const nameOf = (el) => {
    const by = el.getAttribute('aria-labelledby');
    if (by) {
      const t = clean(by.split(/\s+/).map((id) => el.ownerDocument.getElementById(id)).filter(Boolean).map((n) => n.textContent).join(' '));
      if (t) return t;
    }
    const own = clean(el.getAttribute('aria-label') || el.getAttribute('alt'));
    if (own) return own;
    if (el.tagName === 'INPUT' && /^(button|submit|reset)$/.test(el.type)) return clean(el.value) || (el.type === 'submit' ? 'Submit' : '');
    const label = labelOf(el);
    if (label) return label;
    if (!/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
      const t = clean(el.innerText);
      if (t) return t;
    }
    return clean(el.getAttribute('title') || el.getAttribute('placeholder'));
  };
  // Each element is measured in its own document and window: the page's, or an iframe's
  const style = (el) => el.ownerDocument.defaultView.getComputedStyle(el);
  // Whether an iframe can be read from here, decided from its attributes without touching it:
  // WebKit reports a touched iframe of another origin as an error of the page under test
  const sameOrigin = (el) => {
    if (el.hasAttribute('sandbox') && !el.sandbox.contains('allow-same-origin')) return false;
    const src = (el.getAttribute('src') || '').trim();
    if (el.hasAttribute('srcdoc') || !src || /^(about|javascript):/i.test(src)) return true;
    try {
      return new URL(src, el.ownerDocument.baseURI).origin === el.ownerDocument.defaultView.location.origin;
    } catch {
      return false;
    }
  };
  const readable = (el) => (sameOrigin(el) ? el.contentDocument : null);
  // What the screen shows of a window. On a phone page wider than the screen, Chromium widens innerWidth and
  // innerHeight to the page (600 px for a 375 px screen) where WebKit does not: the visual viewport
  // is what the person sees in both (zoomed out to fit, when Chromium shows the page that way).
  // An iframe shows its whole window, inside its box.
  const shown = (view) => {
    const vv = view === window && window.visualViewport;
    if (!vv) return { left: 0, top: 0, right: view.innerWidth, bottom: view.innerHeight };
    return { left: vv.offsetLeft, top: vv.offsetTop, right: vv.offsetLeft + vv.width, bottom: vv.offsetTop + vv.height };
  };
  // Where a point of a document's viewport is on the screen, or null when an iframe around it
  // does not show it (off its parent's screen, or covered there)
  const onTop = (doc, x, y) => {
    for (let view = doc.defaultView; view !== window; view = view.parent) {
      const f = view.frameElement;
      const r = f.getBoundingClientRect();
      const s = style(f);
      x += r.left + f.clientLeft + parseFloat(s.paddingLeft);
      y += r.top + f.clientTop + parseFloat(s.paddingTop);
      const up = f.ownerDocument;
      const b = shown(up.defaultView);
      if (x < b.left || y < b.top || x > b.right || y > b.bottom || up.elementFromPoint(x, y) !== f) return null;
    }
    return { x, y };
  };
  const onScreen = (el) => {
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const r = el.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const box = shown(view);
    if (r.width < 2 || r.height < 2 || cx < box.left || cy < box.top || cx > box.right || cy > box.bottom) return null;
    const s = style(el);
    // A checkbox drawn by its label (opacity 0 over a picture) can still be tapped, as Playwright knows
    if (s.visibility === 'hidden' || (Number(s.opacity) === 0 && !/^(checkbox|radio|file)$/.test(el.type || ''))) return null;
    // Visible if a point of it is on top: its center, or a point to the left or right (another
    // element's empty box, such as a full-width list of links, can cover the center of a short text)
    const hit = (top) => top && (top === el || el.contains(top) || (el.labels && Array.from(el.labels).some((l) => l.contains(top))));
    for (const fx of [0.5, 0.2, 0.8]) {
      const x = r.left + r.width * fx;
      if (x < box.left || x > box.right || !hit(doc.elementFromPoint(x, cy))) continue;
      const at = onTop(doc, x, cy);
      if (at) return { left: r.left + at.x - x, top: r.top + at.y - cy, width: r.width, height: r.height };
    }
    return null;
  };
  // A checkbox or a radio drawn by its label over it (a styled box over a hidden input): the part
  // of the label on top of its center, which takes a person's click; null when the input is on top
  const labelOver = (el) => {
    if (!el.labels || !el.labels.length) return null;
    const r = el.getBoundingClientRect();
    const top = el.ownerDocument.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return top && top !== el && !el.contains(top) && Array.from(el.labels).some((l) => l.contains(top)) ? top : null;
  };
  // WCAG 2.5.8 leaves a link inside a sentence out of the target size rule
  const inProse = (el) => {
    if (el.tagName !== 'A' || style(el).display !== 'inline') return false;
    const block = el.closest('p,li,dd,td,blockquote,figcaption');
    return !!block && clean(block.innerText).length > clean(el.innerText).length + 10;
  };
  // A file field, or the label of one: a styled label often stands for a hidden file field
  const fileField = (el) => {
    const input = el.tagName === 'LABEL' ? el.control : el;
    return input && input.tagName === 'INPUT' && input.type === 'file' ? input : null;
  };
  const valueOf = (el) => {
    const file = fileField(el);
    if (file) return Array.from(file.files || []).map((f) => f.name).join(', ');
    if (/^(checkbox|radio)$/.test(el.type || '')) return el.checked ? 'checked' : 'not checked';
    if (el.tagName === 'SELECT') return clean(el.selectedOptions[0] && el.selectedOptions[0].text);
    if (el.type === 'password') return el.value ? '(hidden)' : '';
    if (/^(INPUT|TEXTAREA)$/.test(el.tagName)) return clean(el.value);
    return '';
  };
  // The focused element, inside the iframe that holds the focus if there is one
  let active = document.activeElement;
  while (active && active.tagName === 'IFRAME' && readable(active)) active = readable(active).activeElement;
  const kept = [];
  const covers = [];
  const keptText = new Set();
  const out = [];
  const frames = [];
  // Lists the elements of one document; `path` is the iframes it is in, from the outermost
  const walk = (doc, path) => {
    for (const el of doc.querySelectorAll(CONTROL + ',' + TEXT + ',iframe')) {
      if (el.tagName === 'IFRAME') {
        frame(el, path);
        continue;
      }
      const control = el.matches(CONTROL);
      if (!control && el.parentElement && el.parentElement.closest(CONTROL)) continue; // text inside a control
      if (!control && !ownText(el)) continue; // only its children hold text: they are listed instead
      if (!control) {
        let up = el.parentElement;
        while (up && !keptText.has(up)) up = up.parentElement;
        if (up) continue; // part of a text already listed
      }
      if (!control && el.querySelector(CONTROL) && clean(el.innerText).length > 120) continue; // a big block of controls
      const r = onScreen(el);
      if (!r) continue;
      const name = nameOf(el);
      if (!control && !name) continue;
      const field = /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName) || el.isContentEditable;
      // The type as written: WebKit makes month and week fields plain text fields, Chromium does not
      const type = el.tagName === 'INPUT' ? (el.getAttribute('type') || 'text').toLowerCase() : '';
      const picker = fileField(el);
      const cover = control ? labelOver(el) : null;
      const target = cover ? cover.getBoundingClientRect() : r; // what a person taps
      kept.push(el);
      covers.push(cover);
      if (!control) keptText.add(el);
      out.push({
        n: kept.length,
        kind: control ? (field ? 'field' : 'control') : 'text',
        role: roleOf(el),
        type,
        range: type === 'range' ? [el.getAttribute('min') || '0', el.getAttribute('max') || '100', el.getAttribute('step') || '1'] : undefined,
        name: name.slice(0, 120),
        label: labelOf(el).slice(0, 120),
        placeholder: clean(el.getAttribute('placeholder')).slice(0, 120),
        testId: el.getAttribute('data-testid') || '',
        text: clean(el.innerText).slice(0, 120),
        value: valueOf(el).slice(0, 80),
        options: el.tagName === 'SELECT' ? Array.from(el.options).map((o) => clean(o.text)).slice(0, 30) : undefined,
        focused: el === active,
        small: control && (target.width < 24 || target.height < 24) && !inProse(el),
        covered: !!cover,
        placeholderOnly: field && !labelOf(el) && !el.getAttribute('aria-label') && !el.getAttribute('aria-labelledby') && !!el.getAttribute('placeholder'),
        file: !picker ? '' : picker.multiple ? 'several' : 'one',
        // Only a page that asks for it: links and images can be dragged by default, to no use
        draggable: el.getAttribute('draggable') === 'true',
        frames: path,
        x: Math.round(r.left),
        y: Math.round(r.top),
        w: Math.round(target.width),
        h: Math.round(target.height),
      });
    }
  };
  // An iframe on the screen: its elements are listed if its document can be read (same origin)
  const frame = (el, path) => {
    const view = el.ownerDocument.defaultView;
    const r = el.getBoundingClientRect();
    const b = shown(view);
    if (r.width < 2 || r.height < 2 || r.right <= b.left || r.bottom <= b.top || r.left >= b.right || r.top >= b.bottom) return;
    if (style(el).visibility === 'hidden') return;
    const title = el.getAttribute('title') || '';
    const name = el.getAttribute('name') || '';
    // Its place among the iframes of its document tells two iframes with the same title apart
    const at = Array.from(el.ownerDocument.querySelectorAll('iframe')).indexOf(el);
    const inner = readable(el); // null for another origin, or a sandbox without allow-same-origin
    frames.push({ title: clean(title).slice(0, 120), src: (el.getAttribute('srcdoc') !== null ? 'about:srcdoc' : el.src).slice(0, 120), readable: !!inner });
    if (inner && inner.documentElement) walk(inner, [...path, { title, name, at }]);
  };
  walk(document, []);
  window.__enigmaTester = kept;
  window.__enigmaTesterCover = covers;
  window.__enigmaTesterInfo = out;
  // The boxes that scroll inside the page (a pane, a toolbar that scrolls sideways), each with the
  // listed elements it is the nearest such box of: "enigma testers scroll down N" scrolls that box
  const scrolls = (box, vertical) => {
    const room = vertical ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;
    return room > 1 && /auto|scroll|overlay/.test(vertical ? style(box).overflowY : style(box).overflowX);
  };
  const boxes = new Map();
  kept.forEach((el, i) => {
    if (el.ownerDocument !== document) return; // a box in an iframe scrolls inside it: not listed
    for (const vertical of [true, false]) {
      let box = el;
      while (box && box !== document.body && box !== document.documentElement && !scrolls(box, vertical)) box = box.parentElement;
      if (!box || box === document.body || box === document.documentElement) continue;
      if (!boxes.has(box)) boxes.set(box, {});
      const axes = boxes.get(box);
      const axis = vertical ? 'y' : 'x';
      axes[axis] = axes[axis] || [];
      if (axes[axis].length < 50) axes[axis].push(i + 1);
    }
  });
  const areas = [];
  for (const [box, axes] of boxes) {
    const r = box.getBoundingClientRect();
    const w = Math.round(Math.min(r.right, innerWidth) - Math.max(r.left, 0));
    const h = Math.round(Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
    if (axes.y) areas.push({ n: axes.y[0], ns: axes.y, axis: 'y', w, h, scroll: Math.round(box.scrollTop), max: Math.round(box.scrollHeight - box.clientHeight) });
    if (axes.x) areas.push({ n: axes.x[0], ns: axes.x, axis: 'x', w, h, scroll: Math.round(box.scrollLeft), max: Math.round(box.scrollWidth - box.clientWidth) });
  }
  areas.sort((a, b) => b.w * b.h - a.w * a.h || a.n - b.n);
  window.__enigmaTesterAreas = areas;
  const doc = document.scrollingElement || document.documentElement;
  return {
    elements: out,
    frames,
    areas: areas.slice(0, 6).map(({ ns, ...area }) => area),
    scroll: Math.round(doc.scrollTop),
    // How far the page scrolls, in each engine's own terms (Chromium's wider innerHeight included)
    max: Math.max(0, Math.round(doc.scrollHeight - innerHeight)),
    // Wider than the screen: clientWidth is the screen's width in both engines, innerWidth is not
    sideways: doc.scrollWidth > doc.clientWidth + 1,
    pageWidth: doc.scrollWidth,
    screenWidth: doc.clientWidth,
  };
}

/**
 * Scrolls as a mouse wheel or a swipe over an element does: the nearest box around it (itself
 * first) that can still scroll that way, else the page. By 60% of that box, at once, even where
 * the site asks for smooth scrolling, so that the next screen and the test see the same place.
 * The compiled test does the same (scrollArea in compile.ts).
 */
export function scrollArea(el, direction) {
  const down = direction === 'down' || direction === 'right';
  const y = direction === 'up' || direction === 'down';
  const doc = el.ownerDocument;
  for (let box = el; box && box !== doc.scrollingElement && box !== doc.body; box = box.parentElement) {
    const s = doc.defaultView.getComputedStyle(box);
    const room = y ? box.scrollHeight - box.clientHeight : box.scrollWidth - box.clientWidth;
    const at = y ? box.scrollTop : box.scrollLeft;
    if (!/auto|scroll|overlay/.test(y ? s.overflowY : s.overflowX) || room < 1 || (down ? at >= room - 1 : at <= 0)) continue;
    const step = Math.round((y ? box.clientHeight : box.clientWidth) * 0.6) * (down ? 1 : -1);
    box.scrollBy({ left: y ? 0 : step, top: y ? step : 0, behavior: 'instant' });
    return;
  }
  const view = doc.defaultView;
  const step = Math.round((y ? view.innerHeight : view.innerWidth) * 0.6) * (down ? 1 : -1);
  view.scrollBy({ left: y ? 0 : step, top: y ? step : 0, behavior: 'instant' });
}

/** The iframe that element n is in, at a depth (0 for the outermost), as the last listElements numbered it. */
export function frameOf(args) {
  const el = (window.__enigmaTester || [])[args[0] - 1];
  const chain = [];
  for (let view = el ? el.ownerDocument.defaultView : null; view && view !== window; view = view.parent) chain.unshift(view.frameElement);
  return chain[args[1]] || null;
}

/** The element numbered n by the last listElements, if it is still in the page. */
export function elementNumber(n) {
  const el = (window.__enigmaTester || [])[n - 1];
  return el && el.isConnected ? el : null;
}

/**
 * Draws a dialog the page under test opened (alert, confirm, prompt, or the question before
 * leaving a page) over the last picture of that page. Runs in a blank page of its own: the page
 * under test waits for the answer and cannot be drawn on. Its texts are set as text, never as markup.
 */
export function drawDialog(args) {
  const add = (parent, tag, css, text) => {
    const el = document.createElement(tag);
    el.style.cssText = css;
    if (text !== undefined) el.textContent = text;
    parent.appendChild(el);
    return el;
  };
  document.body.style.cssText = 'margin:0;font:15px/1.4 system-ui,sans-serif;color:#111;background:#ddd';
  const behind = add(document.body, 'img', 'position:fixed;left:0;top:0;width:100%;height:100%;object-fit:cover;object-position:left top');
  add(document.body, 'div', 'position:fixed;left:0;top:0;width:100%;height:100%;background:rgba(0,0,0,.45)');
  const box = add(document.body, 'div', 'position:fixed;left:50%;top:12%;transform:translateX(-50%);width:min(420px,88vw);box-sizing:border-box;background:#fff;border-radius:10px;box-shadow:0 8px 30px rgba(0,0,0,.4);padding:18px 20px');
  // A browser shows its own words before leaving a page, not the site's
  const leaving = args.type === 'beforeunload';
  add(box, 'div', 'font-size:13px;color:#555;margin-bottom:8px', leaving ? 'Leave this page?' : args.host + ' says');
  add(box, 'div', 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:45vh;overflow:hidden', leaving ? 'Changes you made may not be saved.' : args.message);
  if (args.type === 'prompt') add(box, 'div', 'margin-top:12px;border:2px solid #2563eb;border-radius:4px;padding:6px 8px;min-height:1.4em;white-space:pre', args.value);
  const buttons = add(box, 'div', 'display:flex;justify-content:flex-end;gap:8px;margin-top:16px');
  const labels = args.type === 'alert' ? ['OK'] : leaving ? ['Stay', 'Leave'] : ['Cancel', 'OK'];
  for (const label of labels) {
    const main = label === 'OK' || label === 'Leave';
    add(buttons, 'div', 'padding:6px 18px;border-radius:6px;' + (main ? 'background:#2563eb;color:#fff' : 'background:#e5e7eb'), label);
  }
  if (!args.behind) return undefined;
  behind.src = args.behind;
  return behind.decode().catch(() => undefined);
}

/** How far an element's document is from the top of the screen: 0, 0 in the page, the place of its iframes in one. */
export function frameOffset(el) {
  let x = 0;
  let y = 0;
  for (let view = el.ownerDocument.defaultView; view && view.frameElement; view = view.parent) {
    const f = view.frameElement;
    const r = f.getBoundingClientRect();
    const s = f.ownerDocument.defaultView.getComputedStyle(f);
    x += r.left + f.clientLeft + parseFloat(s.paddingLeft);
    y += r.top + f.clientTop + parseFloat(s.paddingTop);
  }
  return { x, y };
}

/**
 * Rings boxes of the screen for a screenshot, in a layer over the page that nothing can cover
 * (a popover, where the browser has them) and that clicks go through. unring removes it, so
 * that the next screenshots are clean. args: [boxes in CSS px of the viewport, color].
 */
export function ring(args) {
  const [boxes, color] = args;
  const layer = document.createElement('div');
  layer.id = '__enigmaTester-ring';
  layer.setAttribute('aria-hidden', 'true');
  layer.style.cssText =
    'position:fixed;inset:0;width:auto;height:auto;max-width:none;max-height:none;margin:0;padding:0;border:0;' +
    'background:transparent;overflow:visible;pointer-events:none;z-index:2147483647';
  for (const b of boxes) {
    const mark = document.createElement('div');
    // A halo of white around the color, so that the ring shows on a dark page and on a light one
    mark.style.cssText =
      `position:absolute;left:${b.x - 5}px;top:${b.y - 5}px;width:${b.w + 10}px;height:${b.h + 10}px;box-sizing:border-box;` +
      `border:3px solid ${color};border-radius:6px;box-shadow:0 0 0 2px #fff,inset 0 0 0 2px #fff`;
    layer.append(mark);
  }
  document.documentElement.append(layer);
  if (typeof layer.showPopover === 'function') {
    layer.popover = 'manual';
    layer.showPopover();
  }
}

export function unring() {
  const layer = document.getElementById('__enigmaTester-ring');
  if (layer) layer.remove();
}

/**
 * Where the keyboard focus is: the focused element, inside the same-origin iframes and shadow
 * roots that hold it, its number in the last list, and its box in the viewport of the top page.
 * `hidden` says what keeps a person from seeing it: it is not displayed, off the screen, or under
 * an element fixed on the screen (a header, a footer, a banner). `lost`: no element has it.
 */
export function focusInfo() {
  const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
  let doc = document;
  let el = document.activeElement;
  let dx = 0;
  let dy = 0;
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    let inner = null;
    try {
      inner = el && el.tagName === 'IFRAME' ? el.contentDocument : null;
    } catch (e) {
      inner = null;
    }
    if (!inner || !inner.activeElement || inner.activeElement === inner.body) break;
    const r = el.getBoundingClientRect();
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    dx += r.left + el.clientLeft + parseFloat(s.paddingLeft);
    dy += r.top + el.clientTop + parseFloat(s.paddingTop);
    doc = inner;
    el = inner.activeElement;
  }
  if (!el || el === doc.body || el === doc.documentElement) return { lost: true };
  const view = doc.defaultView;
  const n = (window.__enigmaTester || []).indexOf(el) + 1;
  const info = n ? (window.__enigmaTesterInfo || [])[n - 1] : null;
  const name = info ? info.name : clean(el.getAttribute('aria-label') || el.innerText || el.getAttribute('placeholder') || el.getAttribute('title'));
  // An element the list did not show is named the way the list would, roughly
  const inputRole = { checkbox: 'checkbox', radio: 'radio', button: 'button', submit: 'button', reset: 'button', range: 'slider' };
  const tagRole = { A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox', SUMMARY: 'button' };
  const role = info
    ? info.role
    : el.getAttribute('role') || (el.tagName === 'INPUT' ? inputRole[el.type] || 'textbox' : tagRole[el.tagName]) || el.localName;
  const what = `${n ? `[${n}] ` : ''}${role}${name ? ` "${name.slice(0, 60)}"` : ''}`;
  const r = el.getBoundingClientRect();
  const box = { x: r.left + dx, y: r.top + dy, w: r.width, h: r.height };
  const describe = (e) => {
    const text = clean(e.innerText);
    return `${e.localName}${text ? ` "${text.length > 40 ? `${text.slice(0, 39)}...` : text}"` : ''}`;
  };
  let hidden = '';
  if (!el.getClientRects().length) hidden = 'it is not displayed';
  else if (view.getComputedStyle(el).visibility !== 'visible') hidden = 'it is hidden (visibility)';
  else if (box.x + box.w <= 0 || box.y + box.h <= 0 || box.x >= innerWidth || box.y >= innerHeight) hidden = 'it is off the screen';
  else {
    // Covered where a person would look for it: at its middle and near its four corners
    let cover = null;
    const points = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
    const covered = points.every(([fx, fy]) => {
      const top = doc.elementFromPoint(r.left + fx * r.width, r.top + fy * r.height);
      if (!top || top === el || el.contains(top) || top.contains(el)) return false;
      // Only what stays on the screen over the page counts: what scrolls with it is laid out beside it
      for (let e = top; e; e = e.parentElement) {
        if (/^(fixed|sticky)$/.test(view.getComputedStyle(e).position)) {
          cover = cover || e;
          return true;
        }
      }
      return false;
    });
    if (covered && cover) hidden = `${describe(cover)} covers it`;
  }
  return { lost: false, what, box, hidden };
}

/**
 * Takes the focus off its element for a moment, without the page hearing of it: until
 * quietRefocus, focus and blur events stop at the window, before any listener of the page.
 */
export function quietBlur() {
  const stop = (e) => e.stopImmediatePropagation();
  const views = [window];
  let el = document.activeElement;
  for (;;) {
    if (el && el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    let inner = null;
    try {
      inner = el && el.tagName === 'IFRAME' ? el.contentDocument : null;
    } catch (e) {
      inner = null;
    }
    if (!inner || !inner.activeElement || inner.activeElement === inner.body) break;
    views.push(inner.defaultView);
    el = inner.activeElement;
  }
  for (const view of views) for (const type of ['focus', 'blur', 'focusin', 'focusout']) view.addEventListener(type, stop, true);
  window.__enigmaTesterQuiet = { el, views, stop };
  if (el && el.blur) el.blur();
}

/** Gives the focus back to the element quietBlur took it from, and lets the page hear focus events again. */
export function quietRefocus() {
  const quiet = window.__enigmaTesterQuiet;
  if (!quiet) return;
  delete window.__enigmaTesterQuiet;
  try {
    // focusVisible: shown as after a key, as it was (browsers that do not know the option ignore it)
    if (quiet.el && quiet.el.focus) quiet.el.focus({ preventScroll: true, focusVisible: true });
  } finally {
    for (const view of quiet.views) for (const type of ['focus', 'blur', 'focusin', 'focusout']) view.removeEventListener(type, quiet.stop, true);
  }
}
