/** A GET through the global rate limiter, for enrichment integrations. */

import axios, { AxiosRequestConfig } from "axios";
import { rateLimiter, ServiceName } from "./rateLimiter";

// Performs a rate-limited GET, resolving to the response body. `service` is the rate-limiter key (SERVICE_CONFIGS in
// rateLimiter.ts); `config` is axios config. `readReply` checks the body inside the limiter, so a service that reports
// errors in a 200 (a quota hit among them) is seen as failing there: thrown with `response.status` 429, it is backed
// off and retried.
export async function rateLimitedGet<T = any>(
    service: ServiceName,
    url: string,
    config?: AxiosRequestConfig,
    readReply?: (body: T) => void
): Promise<T> {
    return rateLimiter.execute(service, async () => {
        const res = await axios.get<T>(url, config);
        readReply?.(res.data);
        return res.data;
    });
}
