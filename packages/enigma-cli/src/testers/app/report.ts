/** The app testers' run as one HTML page that opens from the disk: each path as a strip of screens. */

import { join } from "node:path";
import { nameOfTarget, parseAppTrace, type AppAction, type AppTrace } from "./trace";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";

/** Texts come from the app under test: every one is escaped. */
const esc = (value: string): string => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function said(action: AppAction): string {
    switch (action.kind) {
        case "launchApp": return action.clearState ? "Open the app, fresh" : "Open the app";
        case "tapOn": return `Tap ${nameOfTarget(action.target)}`;
        case "longPressOn": return `Hold ${nameOfTarget(action.target)}`;
        case "inputText": return typeof action.text === "string" ? `Type "${action.text}"` : `Type the value of ${action.text.param}`;
        case "eraseText": return "Empty the field";
        case "hideKeyboard": return "Hide the keyboard";
        case "pressKey": return `Press ${action.key}`;
        case "swipe": return `Swipe ${action.direction}`;
        case "openLink": return `Open ${action.url}`;
    }
}

function strip(trace: AppTrace, out: string): string {
    const steps = trace.steps.map((step) => {
        const screen = step.evidence?.screen;
        // The path of a picture is data of a trace anyone may edit: only a run's own screenshots are shown.
        const image = screen && /^runs\/[a-z0-9-]+\/\d+\.png$/.test(screen) && existsSync(join(out, screen)) ? `<a href="../${screen}"><img src="../${screen}" alt="" loading="lazy"></a>` : "<div class=\"none\">no screenshot</div>";
        const checks = step.checkpoints.map(({ check, observed }) => `<li class="${observed ? "bug" : "held"}">${observed ? "Bug: should be" : "Checked:"} ${check.kind === "visible" ? "visible" : "hidden"}, ${esc(nameOfTarget(check.target))}</li>`).join("");
        return `<figure>${image}<figcaption><b>${esc(said(step.action))}</b>${step.intent ? `<p>${esc(step.intent)}</p>` : ""}${checks ? `<ul>${checks}</ul>` : ""}</figcaption></figure>`;
    });
    const bugs = trace.steps.flatMap((s) => s.checkpoints).filter((c) => c.observed).length;
    return `<section><h2>${esc(trace.id)}${bugs ? ` <span class="bug">${bugs} known bug${bugs > 1 ? "s" : ""}</span>` : ""}</h2><p>${esc(trace.persona.profile)} ${esc(trace.platform)}, ${esc(trace.appId)}</p><div class="strip">${steps.join("")}</div></section>`;
}

const STYLE = `:root{color-scheme:light dark}body{font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:1200px;padding:24px 16px}
h2{margin:32px 0 4px;overflow-wrap:anywhere}p{margin:4px 0}.strip{display:flex;gap:16px;overflow-x:auto;padding:12px 0}
figure{flex:0 0 200px;min-width:0;margin:0}img{width:100%;border:1px solid #8886;border-radius:8px}.none{display:grid;place-items:center;height:200px;border:1px dashed #8888;border-radius:8px}
figcaption{overflow-wrap:anywhere}ul{list-style:none;margin:4px 0;padding:0}.bug{color:#c62828}.held{color:#2e7d32}pre{white-space:pre-wrap;overflow-wrap:anywhere;border:1px solid #8886;border-radius:8px;padding:12px}
@media (prefers-color-scheme:dark){.bug{color:#ff8a80}.held{color:#81c784}}`;

export function writeAppReport(out: string): string {
    const read = (dir: string, name: string): string[] => existsSync(join(out, dir)) ? readdirSync(join(out, dir)).sort().filter((f) => f.endsWith(name)).map((f) => join(out, dir, f)) : [];
    const traces = read("traces", ".trace.json").flatMap((file) => { try { return [parseAppTrace(JSON.parse(readFileSync(file, "utf8")))]; } catch { return []; } });
    const texts = [
        ...read("maps", ".md"),
        ...(existsSync(join(out, "runs")) ? readdirSync(join(out, "runs")).sort().map((p) => join(out, "runs", p, "report.md")).filter(existsSync) : [])
    ];
    if (!traces.length && !texts.length) throw new Error(`no run in ${out} yet`);
    const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>App testers report</title><style>${STYLE}</style></head><body><h1>App testers report</h1>
<p>${traces.length} paths, ${new Set(traces.map((t) => t.persona.id)).size} personas</p>
${texts.map((file) => `<section><h2>${esc(file.slice(out.length + 1).replaceAll("\\", "/"))}</h2><pre>${esc(readFileSync(file, "utf8"))}</pre></section>`).join("\n")}
${traces.map((t) => strip(t, out)).join("\n")}
</body></html>
`;
    mkdirSync(join(out, "report"), { recursive: true });
    const file = join(out, "report", "index.html");
    writeFileSync(file, page);
    return file;
}
