import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Next's rewrite to the backend replaces X-Forwarded-Host with its own Host, so the backend never sees the address
 * a reverse proxy served. This sends the host and scheme as `X-Kima-*`, overwriting any value a client sends.
 */
export function proxy(request: NextRequest) {
    const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0].trim();
    const headers = new Headers(request.headers);
    headers.set("x-kima-host", forwarded || request.headers.get("host") || "");
    const forwardedProto = request.headers.get("x-forwarded-proto")?.split(",")[0].trim();
    headers.set("x-kima-proto", forwardedProto || request.nextUrl.protocol.replace(":", ""));
    return NextResponse.next({ request: { headers } });
}

/** The paths next.config.ts rewrites to the backend. */
export const config = { matcher: ["/api/:path*", "/rest/:path*", "/health"] };
