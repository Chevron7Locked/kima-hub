import type { InputHTMLAttributes, ReactNode } from "react";
import { cn } from "@/lib/cn";

/** A text box on the signed-out pages. `invalid` marks a value the form refused. */
type AuthInputProps = InputHTMLAttributes<HTMLInputElement> & { invalid?: boolean };

export function AuthInput({ invalid = false, className, ...props }: AuthInputProps) {
    return (
        <input
            {...props}
            className={cn(
                "w-full px-4 py-2.5 bg-white/5 border rounded-lg text-white placeholder:text-[var(--text-muted)] focus:outline-none focus:ring-2 focus:ring-brand/30 focus:border-transparent transition-all duration-200",
                invalid ? "border-danger/50" : "border-white/10",
                className,
            )}
        />
    );
}

/** A labelled text box; `id` joins the label to the input, and `hint` is a line under it. */
export function AuthField({
    label,
    id,
    hint,
    ...input
}: { label: ReactNode; id: string; hint?: ReactNode } & AuthInputProps) {
    return (
        <div>
            <label htmlFor={id} className="block text-sm font-medium text-[var(--text-primary)] mb-1.5">
                {label}
            </label>
            <AuthInput id={id} {...input} />
            {hint && <p className="text-xs text-[var(--text-secondary)] mt-2">{hint}</p>}
        </div>
    );
}

/** The reason a sign-in or setup step was refused. */
export function AuthError({ children }: { children: ReactNode }) {
    return <div role="alert" className="bg-danger/10 border border-danger/30 rounded-lg p-4 text-sm text-danger-light animate-shake">{children}</div>;
}
