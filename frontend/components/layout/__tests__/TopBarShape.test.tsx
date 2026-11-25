/**
 * The top bar's icon controls are one round shape: sync, activity, settings and logout on desktop, menu and activity on
 * phone and tablet. Logout is the same shape in the danger colour. The router, auth, downloads and queries are
 * stand-ins.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createRoot, type Root } from "react-dom/client";
import React, { act } from "react";

vi.mock("next/navigation", () => ({
    usePathname: () => "/",
    useRouter: () => ({ push: vi.fn() }),
    useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
    default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => <a href={href} {...rest}>{children}</a>,
}));
const viewport = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/useMediaQuery", () => ({ useIsMobile: () => viewport.mobile, useIsTablet: () => false }));
vi.mock("@/hooks/useLibrarySync", () => ({ useLibrarySync: () => ({ sync: vi.fn(), syncing: false }) }));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ logout: vi.fn(), user: { id: "u1" } }) }));
vi.mock("@/lib/download-context", () => ({
    useDownloadContext: () => ({ pendingDownloads: [], downloadStatus: { hasActiveDownloads: false, activeDownloads: [] } }),
}));
vi.mock("@/components/whats-new/useVersionChip", () => ({
    useVersionChip: () => ({ label: "version", title: "version", openCount: 0, update: false }),
}));
vi.mock("@/components/whats-new/WhatsNewGate", () => ({ openWhatsNewOrChangelog: vi.fn() }));
vi.mock("@/components/activity/ActivityBody", () => ({
    ActivityOptions: () => null,
    ActivityPane: () => null,
    useActivityCounts: () => ({ unread: 0, downloads: 0, any: false }),
}));

import { TopBar } from "@/components/layout/TopBar";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    viewport.mobile = false;
});
afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
});

const classes = (el: Element | null) => (el?.getAttribute("class") ?? "").split(/\s+/);

describe("the top bar's icon controls", () => {
    it("share one round shape: sync, activity, settings and logout", async () => {
        await act(async () => root.render(<TopBar />));
        const controls = [
            host.querySelector('[title="sync library"]'),
            host.querySelector('[aria-label="toggle activity panel"]'),
            host.querySelector('[aria-label="settings"]'),
            host.querySelector('[aria-label="logout"]'),
        ];
        for (const control of controls) {
            expect(control).not.toBeNull();
            const c = classes(control);
            expect(c).toContain("rounded-full");
            expect(c).toContain("w-11");
            expect(c).toContain("h-11");
            expect(c).not.toContain("rounded-lg");
        }
    });

    it("share one round shape on the phone bar: menu and activity", async () => {
        viewport.mobile = true;
        await act(async () => root.render(<TopBar />));
        for (const control of [
            host.querySelector('[aria-label="open menu"]'),
            host.querySelector('[aria-label="toggle activity panel"]'),
        ]) {
            expect(control).not.toBeNull();
            const c = classes(control);
            expect(c).toContain("rounded-full");
            expect(c).toContain("w-11");
            expect(c).toContain("h-11");
            expect(c).not.toContain("rounded-lg");
        }
    });

    it("gives logout the danger colour through the icon style, not a colour override", async () => {
        await act(async () => root.render(<TopBar />));
        const logout = classes(host.querySelector('[aria-label="logout"]'));
        expect(logout).toContain("text-danger-light");
        expect(logout).toContain("hover:bg-danger/10");
        expect(classes(host.querySelector('[aria-label="settings"]'))).not.toContain("text-danger-light");
    });
});
