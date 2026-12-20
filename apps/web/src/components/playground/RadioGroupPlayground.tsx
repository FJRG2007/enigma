import { useState } from "react";
import { Playground, type Control } from "./Playground";
import { RadioGroup } from "@enigmax/primitives/react/radio-group";

/**
 * The radio group's playground. The preview is the real component, so the arrow keys, Tab and
 * the disabled option behave exactly as they will in your app.
 */

interface Values extends Record<string, string | boolean> {
    label: string;
    description: string;
    orientation: string;
    descriptions: boolean;
    disabledOption: boolean;
    required: boolean;
    error: string;
    disabled: boolean;
}

const CONTROLS: Control<Values>[] = [
    { name: "label", label: "Label", type: "text", placeholder: "Status" },
    { name: "description", label: "Description", type: "text", placeholder: "Controls whether the rule evaluates incoming traffic." },
    {
        name: "orientation", label: "Orientation", type: "select",
        options: [
            { value: "vertical", label: "vertical" },
            { value: "horizontal", label: "horizontal" }
        ]
    },
    { name: "descriptions", label: "Option descriptions", type: "boolean" },
    { name: "disabledOption", label: "A disabled option", type: "boolean" },
    { name: "required", label: "Required", type: "boolean" },
    { name: "error", label: "Error", type: "text", placeholder: "Choose a status to continue." },
    { name: "disabled", label: "Disabled", type: "boolean" }
];

const INITIAL: Values = {
    label: "Status",
    description: "Controls whether the rule evaluates incoming traffic.",
    orientation: "vertical",
    descriptions: false,
    disabledOption: false,
    required: false,
    error: "",
    disabled: false
};

function options(values: Values) {
    return [
        { value: "active", label: "Active", description: values.descriptions ? "Every request is checked against the rule." : undefined },
        { value: "paused", label: "Paused", description: values.descriptions ? "Kept, but skipped until resumed." : undefined, disabled: values.disabledOption },
        { value: "disabled", label: "Disabled", description: values.descriptions ? "Never evaluated." : undefined }
    ];
}

const quote = (text: string): string => JSON.stringify(text);

/** Only the props that are not defaults, so the code reads like something you would write. */
function code(values: Values): string {
    const props: string[] = [];
    if (values.label) props.push(`label=${quote(values.label)}`);
    if (values.description) props.push(`description=${quote(values.description)}`);
    if (values.orientation !== "vertical") props.push(`orientation="${values.orientation}"`);
    if (values.required) props.push("required");
    if (values.error) props.push(`error=${quote(values.error)}`);
    if (values.disabled) props.push("disabled");
    props.push("options={options}", "value={status}", "onValueChange={setStatus}");

    const list = options(values).map((option) => {
        const parts = [`value: "${option.value}"`, `label: "${option.label}"`];
        if (option.description) parts.push(`description: ${quote(option.description)}`);
        if (option.disabled) parts.push("disabled: true");
        return `    { ${parts.join(", ")} }`;
    });

    return [
        'import { RadioGroup } from "@enigmax/primitives/react/radio-group";',
        "",
        `const options = [\n${list.join(",\n")}\n];`,
        "",
        `<RadioGroup\n${props.map((prop) => `    ${prop}`).join("\n")}\n/>`
    ].join("\n");
}

function Preview({ values }: { values: Values; }) {
    const [status, setStatus] = useState<string | null>("active");
    return (
        <RadioGroup
            label={values.label || undefined}
            aria-label={values.label ? undefined : "Status"}
            description={values.description || undefined}
            orientation={values.orientation === "horizontal" ? "horizontal" : "vertical"}
            required={values.required}
            error={values.error || undefined}
            disabled={values.disabled}
            options={options(values)}
            value={status}
            onValueChange={setStatus}
        />
    );
}

export function RadioGroupPlayground() {
    return <Playground<Values> controls={CONTROLS} initial={INITIAL} code={code} render={(values) => <Preview values={values} />} />;
}
