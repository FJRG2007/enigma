"use client";

import type { ReactNode } from "react";
import * as parts from "@/react/radio-group/root";
import type { RadioGroupRootProps, RadioGroupItemProps } from "@/react/radio-group/root";

/** One choice in `options`. */
export interface RadioGroupOption {
    value: string;
    label: ReactNode;
    description?: ReactNode;
    disabled?: boolean;
}

export type RadioGroupProps = Omit<RadioGroupRootProps, "children"> & {
    options: RadioGroupOption[];
    /** Props for every item, such as a `className`. */
    itemProps?: Omit<RadioGroupItemProps, "value" | "label" | "description" | "disabled">;
};

/**
 * The radio group, assembled.
 *
 * ```tsx
 * <RadioGroup
 *     label="Status"
 *     description="Controls whether the rule evaluates incoming traffic."
 *     options={[{ value: "active", label: "Active" }, { value: "disabled", label: "Disabled" }]}
 *     value={status}
 *     onValueChange={setStatus}
 * />
 * ```
 *
 * `RadioGroup.Root` and `RadioGroup.Item` are the same component as parts, for items that
 * are not a flat list.
 */
export function RadioGroup(props: RadioGroupProps): ReactNode {
    const { options, itemProps, ...root } = props;
    return (
        <parts.RadioGroupRoot {...root}>
            {options.map((option) => (
                <parts.RadioGroupItem
                    {...itemProps}
                    key={option.value}
                    value={option.value}
                    label={option.label}
                    description={option.description}
                    disabled={option.disabled}
                />
            ))}
        </parts.RadioGroupRoot>
    );
}

RadioGroup.Root = parts.RadioGroupRoot;
RadioGroup.Item = parts.RadioGroupItem;

export * from "@/react/radio-group/root";
export { RADIO_GROUP_STYLES } from "@/react/radio-group/styles";
