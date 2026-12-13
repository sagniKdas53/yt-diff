/**
 * The process-wide cookie lease manager, built from the environment once.
 * See `cookie-leases.ts`.
 */
import { createCookieLeaseManagerFromEnv } from "./cookie-leases.ts";

export const cookieLeases = createCookieLeaseManagerFromEnv();

export {
  CookieLeaseManager,
  dumpsTraffic,
  scrubStream,
} from "./cookie-leases.ts";
export type { CookieLease, LeasedProcess } from "./cookie-leases.ts";
