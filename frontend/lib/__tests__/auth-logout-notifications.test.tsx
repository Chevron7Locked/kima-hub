// Signing out or in drops tray rows still waiting for the server, so the next person does not receive them.
import { describe, it, expect, vi } from "vitest";
import React, { act } from "react";
import { mountHost } from "@/lib/__tests__/helpers/dom";

const { api, forget } = vi.hoisted(() => ({
    api: { getCurrentUser: vi.fn(), login: vi.fn(), logout: vi.fn(), deleteAccount: vi.fn() },
    forget: vi.fn(),
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => "/login" }));
vi.mock("../api", () => ({ api }));
vi.mock("../second-factor", () => ({ secondFactorRequired: () => false }));
vi.mock("../notify", () => ({ forgetUnrecordedNotifications: forget }));

import { AuthProvider, useAuth } from "../auth-context";

const dom = mountHost();

async function mountAuth() {
    let auth!: ReturnType<typeof useAuth>;
    function Probe() {
        auth = useAuth();
        return null;
    }
    await act(async () => dom.root.render(<AuthProvider><Probe /></AuthProvider>));
    return () => auth;
}

describe("signing out", () => {
    it("drops waiting tray rows once the server has signed the person out", async () => {
        api.getCurrentUser.mockRejectedValue(new Error("no session"));
        api.logout.mockResolvedValue({});
        const auth = await mountAuth();
        await act(async () => auth().logout());
        expect(forget).toHaveBeenCalledTimes(1);
    });

    it("drops them once the account is deleted", async () => {
        forget.mockClear();
        api.getCurrentUser.mockRejectedValue(new Error("no session"));
        api.deleteAccount.mockResolvedValue({});
        const auth = await mountAuth();
        await act(async () => auth().deleteAccount());
        expect(forget).toHaveBeenCalledTimes(1);
    });

    it("keeps them when the sign-out failed, since the same person is still signed in", async () => {
        forget.mockClear();
        api.getCurrentUser.mockRejectedValue(new Error("no session"));
        api.logout.mockRejectedValue(new Error("server error"));
        const auth = await mountAuth();
        await act(async () => { await auth().logout().catch(() => {}); });
        expect(forget).not.toHaveBeenCalled();
    });
});

describe("signing in", () => {
    it("drops waiting tray rows before the new session's first request, also on the second-factor step", async () => {
        const order: string[] = [];
        forget.mockReset().mockImplementation(() => { order.push("forget"); });
        api.getCurrentUser.mockRejectedValue(new Error("no session"));
        api.login.mockImplementation(async () => { order.push("login"); return { id: "u2", onboardingComplete: true }; });
        const auth = await mountAuth();
        await act(async () => auth().login("someone", "pw", "123456"));
        expect(order).toEqual(["forget", "login"]);
    });
});
