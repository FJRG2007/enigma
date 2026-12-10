import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Tooltip, Tooltips } from "@/react/tooltip";

interface FixtureWindow extends Window {
    __ready: boolean;
}

/**
 * The React half: `<Tooltips />` turning titles React renders into the styled tooltip, a title
 * that React rewrites while the tooltip is open, and `<Tooltip>` with content that changes
 * under the pointer ("Copy" -> "Copied").
 */
function App(): React.JSX.Element {
    const [count, setCount] = useState(0);
    const [copied, setCopied] = useState(false);
    return (
        <div style={{ padding: 120, display: "flex", gap: 8 }}>
            <Tooltips delay={200} />
            <button id="counter" title={`Pressed ${count} times`} onClick={() => setCount(count + 1)}>Count</button>
            <Tooltip content={copied ? "Copied" : "Copy link"}>
                {/* enigma:allow-text-actions - a fixture: the tooltip is what is under test */}
                <button id="copy" onClick={() => setCopied(true)}>Copy</button>
            </Tooltip>
            <button id="rerender" title={`Count is ${count}`}>Reads the count</button>
            <button id="bump" onClick={() => setCount(count + 1)}>Bump</button>
        </div>
    );
}

createRoot(document.getElementById("root")!).render(<App />);
requestAnimationFrame(() => { (window as unknown as FixtureWindow).__ready = true; });
