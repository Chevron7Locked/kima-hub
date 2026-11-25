import type { FormEvent, InputHTMLAttributes, ReactNode, Ref } from "react";
import { Search } from "lucide-react";
import { cn } from "@/lib/cn";

const SIZE = {
    compact: { icon: "left-3 w-4 h-4", input: "h-11 pl-10 pr-3 text-sm" },
    default: { icon: "left-4 w-5 h-5", input: "h-12 pl-12 pr-4 text-sm" },
    // On a TV the focus border is the only cue the remote has, so it is brand amber.
    tv: { icon: "left-5 w-6 h-6", input: "h-16 pl-14 pr-6 text-xl focus:border-brand" },
} as const;

/**
 * The search box: a rounded text box named "search" with a magnifier, in a form. `size` is the screen it sits on (`tv`
 * is the ten-foot size); other input attributes pass through to the input, and `trailing` sits at its right edge.
 */
export function SearchField({
    value,
    onChange,
    onSubmit,
    size,
    inputRef,
    trailing,
    tvSection,
    formClassName,
    ...input
}: Omit<InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "onSubmit" | "size"> & {
    value: string;
    onChange: (value: string) => void;
    onSubmit: (e: FormEvent<HTMLFormElement>) => void;
    size: keyof typeof SIZE;
    inputRef?: Ref<HTMLInputElement>;
    trailing?: ReactNode;
    tvSection?: string;
    formClassName?: string;
}) {
    return (
        <form onSubmit={onSubmit} className={formClassName}>
            <div className="relative" data-tv-section={tvSection}>
                <Search aria-hidden="true" className={cn("absolute top-1/2 -translate-y-1/2 text-[var(--text-secondary)]", SIZE[size].icon)} />
                <input
                    autoCapitalize="none"
                    autoCorrect="off"
                    {...input}
                    ref={inputRef}
                    type="text"
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    aria-label="search"
                    className={cn(
                        "w-full bg-[var(--bg-tertiary)] hover:bg-[var(--bg-hover)] border-2 border-transparent focus:border-white/20 rounded-full text-white placeholder:text-[var(--text-muted)] transition-all duration-200 outline-none",
                        SIZE[size].input,
                    )}
                />
                {trailing}
            </div>
        </form>
    );
}
