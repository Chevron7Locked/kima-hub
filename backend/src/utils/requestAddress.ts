import type { Request } from "express";

/** Whether `trust proxy` trusts the sender (with `1`, every sender), by Express's undocumented compiled test. */
function senderTrusted(req: Request): boolean {
    const trusts = req.app.get("trust proxy fn") as (address: string, hop: number) => boolean;
    return trusts(req.socket.remoteAddress ?? "", 0);
}

/** The host the browser asked for: `X-Kima-Host` (the web app) or `X-Forwarded-Host`, from a trusted sender. */
export function requestHost(req: Request): string | undefined {
    const carried = req.get("x-kima-host") || req.get("x-forwarded-host");
    if (carried && senderTrusted(req)) return carried.split(",")[0].trim();
    return req.get("host");
}

/** `http` or `https`: the web app's `X-Kima-Proto` from a trusted sender, else Express's own reading of the request. */
function requestScheme(req: Request): string {
    const carried = req.get("x-kima-proto")?.split(",")[0].trim().toLowerCase();
    if ((carried === "http" || carried === "https") && senderTrusted(req)) return carried;
    return req.protocol;
}

/** The address a person reached Kima at, such as `https://music.example.com`, for a link they or an app will open. */
export function requestBase(req: Request): string {
    return `${requestScheme(req)}://${requestHost(req) ?? ""}`;
}
