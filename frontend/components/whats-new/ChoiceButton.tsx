"use client";

import { Check } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { GradientSpinner } from "@/components/ui/GradientSpinner";

/** One answer to a What's new question: brand-filled with a tick once chosen, a spinner while the answer is sent. */
export function ChoiceButton({
    label,
    selected,
    onClick,
    busy = false,
    disabled = false,
    testId,
}: {
    label: string;
    selected: boolean;
    onClick: () => void;
    busy?: boolean;
    disabled?: boolean;
    testId?: string;
}) {
    return (
        <Button
            variant={selected ? "primary" : "secondary"}
            onClick={onClick}
            disabled={disabled}
            aria-pressed={selected}
            data-testid={testId}
        >
            {busy ? <GradientSpinner size="sm" /> : selected ? <Check className="w-4 h-4" /> : null}
            {label}
        </Button>
    );
}
