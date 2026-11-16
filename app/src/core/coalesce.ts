// Collapses bursts of refresh requests into as few runs as possible.
//
// A commit makes the UI ask for Status and Refs itself and then get watcher events for the same
// change (workTreeChanged, indexChanged, refsChanged) about 150 ms later; a rebase or a fetch can
// send a dozen refsChanged in a row. Each call here waits `delayMs` for more calls to join it,
// runs once, and calls that arrive while it runs share one trailing run. So: never two runs at
// once (answers arrive in order), at most one queued, and a burst inside the window costs one.

export interface Coalescer {
  /** Asks for a run; resolves when a run that started after this call has finished. */
  (): Promise<void>;
  /** Drops a pending (not yet started) run; a run in progress finishes. */
  cancel(): void;
}

export interface CoalesceTimers {
  set(fn: () => void, ms: number): unknown;
  clear(id: unknown): void;
}

const realTimers: CoalesceTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
};

export function coalesce(fn: () => Promise<void>, delayMs = 0, timers: CoalesceTimers = realTimers): Coalescer {
  let running = false;
  let timer: unknown = null;
  /** Callers waiting for the next run to start and finish. */
  let waiting: (() => void)[] = [];

  const start = () => {
    timer = null;
    if (running) return; // the run in progress picks the waiters up when it ends
    void loop();
  };

  const loop = async () => {
    running = true;
    try {
      while (waiting.length) {
        const batch = waiting;
        waiting = [];
        try {
          await fn();
        } catch {
          /* fn reports its own errors */
        }
        for (const done of batch) done();
        // Calls made during the run: give them the same window to gather more.
        if (waiting.length && delayMs > 0) await new Promise<void>((ok) => timers.set(ok, delayMs));
      }
    } finally {
      running = false;
    }
  };

  const call = (() =>
    new Promise<void>((resolve) => {
      waiting.push(resolve);
      if (running || timer !== null) return;
      if (delayMs > 0) timer = timers.set(start, delayMs);
      else start();
    })) as Coalescer;

  call.cancel = () => {
    if (timer !== null) timers.clear(timer);
    timer = null;
    const dropped = waiting;
    waiting = [];
    for (const done of dropped) done();
  };
  return call;
}
