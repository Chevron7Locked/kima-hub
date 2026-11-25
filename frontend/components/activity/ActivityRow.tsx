import type { ReactNode } from "react";
import { ActivityIcon } from "./ActivityIcon";

/**
 * One row of the alerts and imports lists: an icon, the body, and actions that show on hover or focus where there is a
 * pointer and always on a touch screen.
 */
export function ActivityRow({
    icon,
    unread = false,
    actions,
    children,
}: {
    icon: ReactNode;
    unread?: boolean;
    actions?: ReactNode;
    children: ReactNode;
}) {
    return (
        <li className="group flex items-start gap-2.5 px-3 py-2 transition-colors duration-150 hover:bg-white/[0.04] focus-within:bg-white/[0.04]">
            <ActivityIcon unread={unread}>{icon}</ActivityIcon>
            <div className="min-w-0 flex-1">{children}</div>
            {actions && (
                <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 touch-reveal">
                    {actions}
                </div>
            )}
        </li>
    );
}
