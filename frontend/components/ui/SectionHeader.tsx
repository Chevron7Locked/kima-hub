import Link from "next/link";
import { ChevronDown, ChevronRight } from "lucide-react";
import { memo, type ButtonHTMLAttributes, type ReactNode, type SelectHTMLAttributes } from "react";
import { Badge } from "@/components/ui/Badge";
import { cn } from "@/lib/cn";

/** The right edge of every section header: small muted text that brightens on hover, 44px tall to hit. */
const actionLook =
    "-my-3 flex min-h-[44px] shrink-0 items-center gap-1.5 rounded py-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-brand/60 text-[var(--text-muted)] transition-colors hover:text-white disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-[var(--text-muted)]";

/**
 * A section header's icon action: a plain muted icon with a 44px hit area; its words are the tooltip and the spoken
 * name.
 */
export function SectionHeaderAction({
    icon,
    label,
    ...props
}: { icon: ReactNode; label: string } & Omit<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "children" | "aria-label" | "title">) {
    return (
        <button
            type="button"
            aria-label={label}
            title={label}
            className="-my-3 -mx-2.5 flex size-11 shrink-0 items-center justify-center rounded-full outline-none focus-visible:ring-2 focus-visible:ring-brand/60 text-[var(--text-muted)] transition-colors hover:text-white disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:text-[var(--text-muted)]"
            {...props}
        >
            {icon}
        </button>
    );
}

/** A section header's sort or count choice, in the same small muted text as its other actions. */
export function SectionHeaderSelect({
    children,
    ...props
}: { children: ReactNode } & Omit<SelectHTMLAttributes<HTMLSelectElement>, "className" | "children">) {
    return (
        <span className="relative -my-3 flex min-h-[44px] shrink-0 items-center text-[var(--text-muted)] transition-colors hover:text-white">
            <select
                className="cursor-pointer appearance-none rounded bg-transparent py-3 pr-5 text-xs tabular-nums text-inherit outline-none focus-visible:ring-2 focus-visible:ring-brand/60 [&>option]:bg-[var(--bg-hover)] [&>option]:text-white"
                {...props}
            >
                {children}
            </select>
            <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-0 w-3.5 h-3.5" />
        </span>
    );
}

type SectionType = "featured" | "track" | "album" | "artist" | "podcast" | "audiobook";

const BAR: Record<SectionType, string> = {
    featured: "bg-brand",
    track: "bg-type-track",
    album: "bg-type-album",
    artist: "bg-type-artist",
    podcast: "bg-type-podcast",
    audiobook: "bg-type-audiobook",
};

interface SectionHeaderProps {
    title: ReactNode;
    type?: SectionType;
    count?: ReactNode;
    /** One muted line under the heading, for what the section is made from or why it is short. Sizes md and sm only. */
    note?: ReactNode;
    badge?: string;
    showAllHref?: string;
    action?: ReactNode;
    size?: "md" | "sm" | "xs";
    className?: string;
}

export const SectionHeader = memo(function SectionHeader({
    title,
    type = "featured",
    count,
    note,
    badge,
    showAllHref,
    action,
    size = "md",
    className,
}: SectionHeaderProps) {
    return (
        <>
            <div className={cn("flex items-center", size === "xs" ? "mb-1 gap-2" : "gap-3", size === "md" && "mb-4", size === "sm" && "mb-3", className)}>
                <span
                    aria-hidden="true"
                    className={cn("w-1 rounded-full shrink-0", size === "md" ? "h-7" : size === "sm" ? "h-6" : "h-3.5", BAR[type])}
                />
                <h2 className={cn("min-w-0 truncate font-bold tracking-tight text-white", size === "md" ? "text-xl" : size === "sm" ? "text-lg" : "text-sm")}>
                    {title}
                </h2>
                {count !== undefined && <span className="t-meta">{count}</span>}
                {/* The source badge gives way on a phone so the title keeps one line. */}
                {badge && <Badge variant="ai" className="hidden sm:inline-flex">{badge}</Badge>}
                <span className="min-w-4 flex-1 border-t border-white/10" />
                {action ? (
                    <span className="flex shrink-0 items-center gap-4">{action}</span>
                ) : showAllHref ? (
                    <Link
                        href={showAllHref}
                        className={cn(actionLook, "group")}
                    >
                        Show all
                        <ChevronRight className="w-3.5 h-3.5 group-hover:translate-x-1 transition-transform" />
                    </Link>
                ) : null}
            </div>
            {note && <p className="-mt-2 mb-3 text-xs text-[var(--text-muted)]">{note}</p>}
        </>
    );
});
