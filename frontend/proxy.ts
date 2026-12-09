import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

/**
 * Next's rewrite to the backend replaces X-Forwarded-Host with its own Host, so the backend never sees the domain
 * a reverse proxy served. This sends it, set here and never taken from the client, as `X-Kima-Host`.
 */
export function proxy(request: NextRequest) {
    const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0].trim();
    const headers = new Headers(request.headers);
    headers.set("x-kima-host", forwarded || request.headers.get("host") || "");
    return NextResponse.next({ request: { headers } });
}

/** The paths next.config.ts rewrites to the backend. */
export const config = { matcher: ["/api/:path*", "/rest/:path*", "/health"] };
