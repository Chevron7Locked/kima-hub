/**
 * The alert rows and the import rows in the activity panel: each shows its title, its facts and its links, and its
 * actions (mark as read, dismiss, cancel import) are reachable by label and do their job on click. The active
 * downloads header counts running and queued downloads apart.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { mountHost } from "./helpers/dom";

const { state, markAsRead, clearNotification, post } = vi.hoisted(() => ({
    state: { notifications: [] as unknown[], imports: [] as unknown[], downloads: [] as unknown[] },
    markAsRead: vi.fn(),
    clearNotification: vi.fn(),
    post: vi.fn(async (..._args: unknown[]) => ({})),
}));
vi.mock("@/hooks/useNotifications", () => ({
    useNotifications: () => ({
        notifications: state.notifications,
        isLoading: false,
        markAsRead,
        clearNotification,
        clearAll: vi.fn(),
    }),
    useActiveDownloads: () => ({ downloads: state.downloads, isLoading: false, refetch: vi.fn() }),
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ isAuthenticated: true }) }));
vi.mock("@/lib/api", () => ({
    api: { get: vi.fn(async () => state.imports), post, request: vi.fn(), getCoverArtUrl: vi.fn() },
}));
vi.mock("next/link", () => ({
    default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
        <a href={href} {...rest}>
            {children}
        </a>
    ),
}));

import { NotificationsTab } from "@/components/activity/NotificationsTab";
import { ImportsTab } from "@/components/activity/ImportsTab";
import { ActiveDownloadsTab } from "@/components/activity/ActiveDownloadsTab";

const dom = mountHost();
const now = new Date().toISOString();

async function render(ui: React.ReactElement) {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
        dom.root.render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
    });
    await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
    });
}
const byLabel = (label: string) => dom.host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);

beforeEach(() => {
    markAsRead.mockReset();
    clearNotification.mockReset();
    post.mockClear();
    state.notifications = [];
    state.imports = [];
    state.downloads = [];
});

describe("alert rows", () => {
    it("shows an unread alert with its message and a link, and marks it read or dismisses it on click", async () => {
        state.notifications = [
            {
                id: "n1",
                type: "download_complete",
                title: "album ready",
                message: "low - double negative",
                read: false,
                createdAt: now,
                metadata: { albumId: "a1" },
            },
        ];
        await render(<NotificationsTab />);

        expect(dom.host.textContent).toContain("album ready");
        expect(dom.host.textContent).toContain("low - double negative");
        expect(dom.host.querySelector("a")?.getAttribute("href")).toContain("a1");
        expect(dom.host.querySelector("a")?.textContent).toBe("view");

        await act(async () => byLabel("mark album ready as read")!.click());
        expect(markAsRead).toHaveBeenCalledWith("n1");
        await act(async () => byLabel("dismiss album ready")!.click());
        expect(clearNotification).toHaveBeenCalledWith("n1");
    });

    it("offers no mark-as-read on an alert that was read", async () => {
        state.notifications = [{ id: "n2", type: "system", title: "all quiet", message: "", read: true, createdAt: now }];
        await render(<NotificationsTab />);

        expect(byLabel("mark all quiet as read")).toBeNull();
        expect(byLabel("dismiss all quiet")).not.toBeNull();
    });
});

describe("import rows", () => {
    const job = (over: Record<string, unknown>) => ({
        id: "j1",
        playlistName: "road trip",
        status: "downloading",
        progress: 40,
        albumsTotal: 4,
        albumsCompleted: 1,
        tracksMatched: 12,
        tracksTotal: 20,
        tracksDownloadable: 20,
        createdPlaylistId: null,
        error: null,
        createdAt: now,
        ...over,
    });

    it("shows a running import's progress and cancels it on click", async () => {
        state.imports = [job({})];
        await render(<ImportsTab />);

        expect(dom.host.textContent).toContain("road trip");
        expect(dom.host.textContent).toContain("1/4 albums");
        await act(async () => byLabel("cancel importing road trip")!.click());
        expect(post).toHaveBeenCalledTimes(1);
        expect(String(post.mock.calls[0][0])).toContain("/cancel");
    });

    it("links a finished import to its playlist and offers no cancel", async () => {
        state.imports = [job({ status: "completed", createdPlaylistId: "p9" })];
        await render(<ImportsTab />);

        const link = dom.host.querySelector("a")!;
        expect(link.textContent).toBe("open the playlist");
        expect(link.getAttribute("href")).toContain("p9");
        expect(byLabel("cancel importing road trip")).toBeNull();
    });

    it("shows a failed import's error", async () => {
        state.imports = [job({ status: "failed", error: "spotify said no" })];
        await render(<ImportsTab />);

        expect(dom.host.textContent).toContain("spotify said no");
    });
});

describe("active downloads header", () => {
    const downloads = (statuses: string[]) =>
        statuses.map((status, i) => ({ id: `d${i}`, subject: `song ${i}`, type: "album", status, createdAt: now }));
    const header = () => dom.host.querySelector("ul")!.previousElementSibling!;
    const pulsing = () => header().querySelector(".animate-pulse");

    it("counts running and queued downloads apart", async () => {
        state.downloads = downloads(["processing", "processing", "processing", "processing", "pending"]);
        await render(<ActiveDownloadsTab />);

        expect(header().textContent).toContain("4 downloading · 1 queued");
        expect(pulsing()).not.toBeNull();
    });

    it("reads only downloading when nothing waits", async () => {
        state.downloads = downloads(["processing", "processing"]);
        await render(<ActiveDownloadsTab />);

        expect(header().textContent).toContain("2 downloading");
        expect(header().textContent).not.toContain("queued");
    });

    it("reads only queued, without the pulsing dot, when nothing is running", async () => {
        state.downloads = downloads(["pending", "pending", "pending"]);
        await render(<ActiveDownloadsTab />);

        expect(header().textContent).toContain("3 queued");
        expect(header().textContent).not.toContain("downloading");
        expect(pulsing()).toBeNull();
    });
});
