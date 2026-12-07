import { useId, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import { cn } from "@/lib/cn";

/**
 * A section that opens and closes under a full-width header (WAI-ARIA APG Disclosure): the header is a button with
 * `aria-expanded`, and while open its `aria-controls` names the region below, which mounts only while open.
 * `icon` sits before the label, `count` after it in muted text; `regionClassName` sizes the region.
 * `tvSection` makes the header a TV remote section of its own, holding one stop.
 */
export function Disclosure({
    open,
    onToggle,
    label,
    icon,
    count,
    regionClassName,
    tvSection,
    children,
}: {
    open: boolean;
    onToggle: () => void;
    label: ReactNode;
    icon?: ReactNode;
    count?: ReactNode;
    regionClassName?: string;
    tvSection?: string;
    children: ReactNode;
}) {
    const regionId = useId();
    return (
        <div className="bg-white/5 rounded-lg overflow-hidden">
            <div data-tv-section={tvSection}>
                <button
                    type="button"
                    onClick={onToggle}
                    aria-expanded={open}
                    aria-controls={open ? regionId : undefined}
                    data-tv-card={tvSection ? true : undefined}
                    className="w-full flex items-center gap-2 px-4 py-3 text-left hover:bg-white/5 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/60"
                >
                    {icon && <span className="flex shrink-0">{icon}</span>}
                    <span className="min-w-0 flex-1 flex items-baseline text-sm">
                        <span className="min-w-0 truncate font-medium text-white">{label}</span>
                        {count != null && (
                            <span className="ml-2 shrink-0 whitespace-nowrap text-xs text-[var(--text-muted)]">{count}</span>
                        )}
                    </span>
                    <ChevronDown
                        aria-hidden
                        className={cn("w-4 h-4 shrink-0 text-[var(--text-muted)] transition-transform", open && "rotate-180")}
                    />
                </button>
            </div>
            {open && (
                <div id={regionId} className={cn("border-t border-white/5", regionClassName)}>
                    {children}
                </div>
            )}
        </div>
    );
}
