import { cn } from "@/lib/cn";

/**
 * A thin bar filled to a share of its width. `value` is the share, 0 to 1 (outside that it stops at empty or full).
 * The fill is brand amber unless `color` (any CSS colour) or `fillClassName` says what the share means.
 */
export function FractionBar({
    value,
    color,
    fillClassName = "bg-brand",
    className,
}: {
    value: number;
    color?: string;
    fillClassName?: string;
    className?: string;
}) {
    const share = Math.min(1, Math.max(0, value));
    return (
        <div aria-hidden="true" className={cn("h-1.5 overflow-hidden rounded-full bg-white/[0.07]", className)}>
            <div
                className={cn("h-full rounded-full transition-[width] duration-200", !color && fillClassName)}
                style={{ width: `${share * 100}%`, background: color }}
            />
        </div>
    );
}
