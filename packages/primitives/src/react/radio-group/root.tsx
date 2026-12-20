"use client";

import { RADIO_GROUP_STYLES } from "@/react/radio-group/styles";
import {
    createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
    type ChangeEvent, type ComponentPropsWithoutRef, type ReactNode
} from "react";

/**
 * The radio group, as parts.
 *
 * ```tsx
 * <RadioGroup.Root label="Status" value={status} onValueChange={setStatus}>
 *     <RadioGroup.Item value="active" label="Active" />
 *     <RadioGroup.Item value="disabled" label="Disabled" />
 * </RadioGroup.Root>
 * ```
 *
 * `<RadioGroup>` in the entry next to this file is the same thing built from an `options`
 * list. Come here for items that are not a flat list - one with a field under it, a card
 * layout, rows rendered from something that is not an array.
 *
 * WHY THE NATIVE INPUT STAYS. Every item is a real `<input type="radio">` sharing one `name`,
 * restyled with `appearance: none`. That is what makes the browser do the parts a hand-made
 * radio gets wrong: Tab lands on the checked item (or the first, with none checked) and leaves
 * the group in one press, the arrow keys move AND select, wrap, and skip disabled items, the
 * value posts with a plain form, `required` blocks the submit, and a screen reader announces
 * "2 of 3". A `role="radio"` div has to rebuild every one of those by hand.
 */

let injected = false;

/** The baseline look, injected once and prepended so the document's own rules win. */
function injectStyles(): void {
    if (injected || typeof document === "undefined") return;
    injected = true;
    if (document.querySelector("[data-enigma-radio-group-styles]")) return;
    const element = document.createElement("style");
    element.setAttribute("data-enigma-radio-group-styles", "");
    element.textContent = RADIO_GROUP_STYLES;
    document.head.prepend(element);
}

export interface RadioGroupContextValue {
    name: string;
    value: string | null;
    disabled: boolean;
    required: boolean;
    select: (value: string) => void;
}

const RadioGroupContext = createContext<RadioGroupContextValue | null>(null);

/** The group an item sits in. Throws outside one, naming the part that was misplaced. */
export function useRadioGroupContext(part: string): RadioGroupContextValue {
    const context = useContext(RadioGroupContext);
    if (!context) throw new Error(`<${part}> must be rendered inside <RadioGroup.Root>.`);
    return context;
}

export interface RadioGroupRootProps extends Omit<ComponentPropsWithoutRef<"div">, "defaultValue" | "onChange" | "role"> {
    /** Controlled value. `null` means nothing is chosen. */
    value?: string | null;
    defaultValue?: string | null;
    onValueChange?: (value: string) => void;
    /** What the form posts the value under. Generated when omitted, so two groups never share one. */
    name?: string;
    required?: boolean;
    /** Every item, whatever each one says. */
    disabled?: boolean;
    /** `"horizontal"` lays the items in a row that wraps. Default `"vertical"`. */
    orientation?: "vertical" | "horizontal";
    /** The group's heading. Without one, pass `aria-label` so the group is still named. */
    label?: ReactNode;
    description?: ReactNode;
    /** A message under the items. Marks the group invalid unless `invalid` says otherwise. */
    error?: ReactNode;
    invalid?: boolean;
    /** Inject the baseline stylesheet. `@enigmax/primitives/radio-group.css` is the same sheet. */
    styles?: boolean;
    children?: ReactNode;
}

export function RadioGroupRoot(props: RadioGroupRootProps): ReactNode {
    const {
        value: valueProp,
        defaultValue = null,
        onValueChange,
        name: nameProp,
        required = false,
        disabled = false,
        orientation = "vertical",
        label,
        description,
        error,
        invalid,
        styles = true,
        children,
        id: idProp,
        ...rest
    } = props;

    // Before paint: a sheet applied after the first frame flashes the operating system's dot.
    useLayoutEffect(() => { if (styles) injectStyles(); }, [styles]);

    const generated = useId();
    const id = idProp ?? generated;
    const name = nameProp ?? `${generated}-radio`;
    const ids = { label: `${id}-label`, description: `${id}-description`, error: `${id}-error` };

    const isControlled = valueProp !== undefined;
    const [inner, setInner] = useState<string | null>(defaultValue);
    const value = isControlled ? valueProp ?? null : inner;

    // Read by the reset handler, which outlives the render it was attached in.
    const latest = useRef({ value, defaultValue, isControlled });
    latest.current = { value, defaultValue, isControlled };
    const onChangeRef = useRef(onValueChange);
    onChangeRef.current = onValueChange;

    const select = useCallback((next: string) => {
        if (next === latest.current.value) return;
        if (!latest.current.isControlled) setInner(next);
        onChangeRef.current?.(next);
    }, []);

    const rootRef = useRef<HTMLDivElement | null>(null);

    // A form reset puts every input back to its `defaultChecked`, behind React's back. The
    // event fires BEFORE the reset happens, so the state follows on the next task and the
    // inputs are written back to what the state says - otherwise the dots and the value
    // disagree until the next render.
    useEffect(() => {
        const form = rootRef.current?.closest("form");
        if (!form) return;
        const onReset = (): void => {
            setTimeout(() => {
                const { isControlled: controlled, defaultValue: initial } = latest.current;
                const target = controlled ? latest.current.value : initial;
                if (!controlled) setInner(initial);
                for (const input of rootRef.current?.querySelectorAll<HTMLInputElement>("input[data-enigma-radio-input]") ?? []) {
                    input.checked = input.value === target;
                }
            }, 0);
        };
        form.addEventListener("reset", onReset);
        return () => form.removeEventListener("reset", onReset);
    }, []);

    const context = useMemo<RadioGroupContextValue>(() => ({ name, value, disabled, required, select }), [name, value, disabled, required, select]);
    const isInvalid = invalid ?? Boolean(error);
    const describedBy = [description ? ids.description : null, error ? ids.error : null, rest["aria-describedby"]].filter(Boolean).join(" ") || undefined;

    return (
        <RadioGroupContext.Provider value={context}>
            <div
                {...rest}
                ref={rootRef}
                id={id}
                role="radiogroup"
                aria-labelledby={label ? ids.label : rest["aria-labelledby"]}
                aria-describedby={describedBy}
                aria-required={required || undefined}
                aria-invalid={isInvalid || undefined}
                aria-disabled={disabled || undefined}
                data-enigma-radio-group=""
                data-orientation={orientation}
                data-invalid={isInvalid ? "" : undefined}
                data-disabled={disabled ? "" : undefined}
            >
                {label ? (
                    <div id={ids.label} data-enigma-radio-group-label="">
                        {label}
                        {required ? <span data-enigma-radio-group-required="" aria-hidden="true">*</span> : null}
                    </div>
                ) : null}
                {description ? <div id={ids.description} data-enigma-radio-group-description="">{description}</div> : null}
                <div data-enigma-radio-group-items="" data-orientation={orientation}>{children}</div>
                {error ? <div id={ids.error} data-enigma-radio-group-error="">{error}</div> : null}
            </div>
        </RadioGroupContext.Provider>
    );
}

export interface RadioGroupItemProps extends Omit<ComponentPropsWithoutRef<"label">, "children"> {
    value: string;
    /** The item's text. `children` takes its place for anything richer. */
    label?: ReactNode;
    /** A second, quieter line under the label, announced with it. */
    description?: ReactNode;
    disabled?: boolean;
    children?: ReactNode;
    /** Props for the input itself: an `autoFocus`, a test id, an `aria-describedby` of your own. */
    inputProps?: Omit<ComponentPropsWithoutRef<"input">, "type" | "name" | "value" | "checked" | "defaultChecked" | "onChange">;
}

export function RadioGroupItem(props: RadioGroupItemProps): ReactNode {
    const { value, label, description, disabled: itemDisabled = false, children, inputProps, ...rest } = props;
    const group = useRadioGroupContext("RadioGroup.Item");
    const itemId = useId();
    const labelId = `${itemId}-label`;
    const descriptionId = `${itemId}-description`;
    const checked = group.value === value;
    const disabled = group.disabled || itemDisabled;

    const onChange = (event: ChangeEvent<HTMLInputElement>): void => {
        if (event.target.checked) group.select(value);
    };

    return (
        <label {...rest} data-enigma-radio-item="" data-checked={checked ? "" : undefined} data-disabled={disabled ? "" : undefined}>
            <input
                {...inputProps}
                type="radio"
                name={group.name}
                value={value}
                checked={checked}
                disabled={disabled}
                required={group.required}
                onChange={onChange}
                // The wrapping label would name the input with the description too, so the
                // name is pointed at the label line alone and the description describes it.
                aria-labelledby={inputProps?.["aria-labelledby"] ?? labelId}
                aria-describedby={[description ? descriptionId : null, inputProps?.["aria-describedby"]].filter(Boolean).join(" ") || undefined}
                data-enigma-radio-input=""
            />
            <span data-enigma-radio-item-text="">
                <span id={labelId} data-enigma-radio-item-label="">{children ?? label}</span>
                {description ? <span id={descriptionId} data-enigma-radio-item-description="">{description}</span> : null}
            </span>
        </label>
    );
}
