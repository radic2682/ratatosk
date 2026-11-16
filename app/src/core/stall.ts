// Timing of the server liveness ping. Browser tests shorten both through window flags.
interface StallFlags {
  __RATATOSK_PING_MS__?: number;
  __RATATOSK_STALL_MS__?: number;
}
const flags = (): StallFlags => (typeof window === "undefined" ? {} : (window as unknown as StallFlags));

/** How often the app pings the server. */
export const pingMs = () => flags().__RATATOSK_PING_MS__ ?? 15_000;

/** A ping unanswered this long shows "server not responding". */
export const stallMs = () => flags().__RATATOSK_STALL_MS__ ?? 12_000;
