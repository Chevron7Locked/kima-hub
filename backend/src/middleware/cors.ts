import cors from "cors";
import type { Request, RequestHandler } from "express";
import { config } from "../config";
import { logger } from "../utils/logger";

/** The host the browser asked for: `X-Kima-Host` (the web app) or `X-Forwarded-Host`, from a trusted sender. */
function requestHost(req: Request): string | undefined {
    // Express keeps its compiled `trust proxy` test under this (undocumented) key; `req.hostname` drops the port.
    const trusts = req.app.get("trust proxy fn") as (address: string, hop: number) => boolean;
    const carried = req.get("x-kima-host") || req.get("x-forwarded-host");
    if (carried && trusts(req.socket.remoteAddress ?? "", 0)) return carried.split(",")[0].trim();
    return req.get("host");
}

function allows(req: Request, origin: string): boolean {
    const listed = config.allowedOrigins;
    if (listed === true || config.nodeEnv === "development" || !Array.isArray(listed) || listed.length === 0) return true;
    if (listed.includes(origin)) return true;
    try {
        return new URL(origin).host === requestHost(req)?.toLowerCase();
    } catch {
        return false;
    }
}

const allowed = cors({ origin: true, credentials: true });

/**
 * The one CORS answer, mounted before the routers. An origin is allowed (credentials included) when there is none,
 * `ALLOWED_ORIGINS` is unset or lists it, or its host and port are the request's own. Any other gets no
 * `Access-Control-*`: a preflight is 204, a GET or HEAD is answered, anything else is 403.
 */
export const corsPolicy: RequestHandler = (req, res, next) => {
    const origin = req.get("origin");
    if (!origin || allows(req, origin)) return allowed(req, res, next);
    logger.debug(`[CORS] Origin ${origin} not in allowlist, not allowed`);
    res.vary("Origin");
    if (req.method === "OPTIONS") {
        res.status(204).end();
    } else if (req.method === "GET" || req.method === "HEAD") {
        next();
    } else {
        res.status(403).json({ error: "Origin not allowed" });
    }
};
