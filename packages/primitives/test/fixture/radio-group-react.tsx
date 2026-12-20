import { useState } from "react";
import { createRoot } from "react-dom/client";
import { RadioGroup } from "@/react/radio-group";

interface FixtureWindow extends Window {
    __ready: boolean;
    __status: string | null;
    __changes: string[];
    __posted: string | null;
    __submits: number;
}

const fixture = window as unknown as FixtureWindow;
fixture.__changes = [];
fixture.__submits = 0;
fixture.__posted = null;

/**
 * The cases a radio group is used for: a controlled setting, an uncontrolled field in a form
 * that posts and resets, a row of long labels in a narrow column, and a group with an error.
 */
function App(): React.JSX.Element {
    const [status, setStatus] = useState<string | null>("active");
    fixture.__status = status;
    return (
        <div style={{ display: "flex", flexDirection: "column", gap: 32, maxWidth: 480 }}>
            <RadioGroup
                data-testid="status"
                label="Status"
                description="Controls whether the rule evaluates incoming traffic."
                value={status}
                onValueChange={(next) => { fixture.__changes.push(next); setStatus(next); }}
                options={[
                    { value: "active", label: "Active" },
                    { value: "paused", label: "Paused", description: "Kept, but skipped until resumed." },
                    { value: "archived", label: "Archived", disabled: true },
                    { value: "disabled", label: "Disabled" }
                ]}
            />
            <button id="reset-status" type="button" onClick={() => setStatus(null)}>Clear status</button>

            <form
                id="plan-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    fixture.__submits++;
                    fixture.__posted = new FormData(event.currentTarget).get("plan") as string | null;
                }}
            >
                <RadioGroup
                    data-testid="plan"
                    name="plan"
                    label="Plan"
                    required
                    defaultValue={null}
                    options={[{ value: "free", label: "Free" }, { value: "pro", label: "Pro" }]}
                />
                <button id="submit" type="submit">Submit</button>
                <button id="reset" type="reset">Reset</button>
            </form>

            <div style={{ width: 220 }}>
                <RadioGroup
                    data-testid="narrow"
                    label="A heading long enough to wrap in a narrow column of settings"
                    orientation="horizontal"
                    defaultValue="a"
                    options={[
                        { value: "a", label: "Supercalifragilisticexpialidociousandthensome" },
                        { value: "b", label: "Evaluate every incoming request against the rule" },
                        { value: "c", label: "Off" }
                    ]}
                />
            </div>

            <RadioGroup data-testid="invalid" label="Region" error="Choose a region to continue." options={[{ value: "eu", label: "Europe" }, { value: "us", label: "United States" }]} />
        </div>
    );
}

createRoot(document.getElementById("root")!).render(<App />);
requestAnimationFrame(() => { fixture.__ready = true; });
