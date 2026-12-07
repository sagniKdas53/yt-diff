/**
 * Collapses concurrent requests for the same work onto one execution.
 *
 * The listing path needed this and did not have it. Downloads did: an entry
 * goes into `downloadProcesses` *before* the semaphore is acquired, so
 * `downloadItemsConcurrently` can see queued downloads and filter duplicates
 * against them. Listing acquires the semaphore first and registers afterwards,
 * so a queued listing is invisible to everything — and on 2026-09-04 the same
 * playlist was submitted twice, twenty-one seconds apart, and both went into
 * the queue. The second run found the playlist already present at the same
 * watch mode, returned "No items found", and surfaced in the UI as a failure
 * of a listing that had in fact just succeeded.
 *
 * Joining rather than rejecting is what makes this invisible to callers: the
 * second caller awaits the first's promise and gets the real result, instead
 * of an error it would have to explain or a silently dropped entry that would
 * shift every later index in the results array.
 */
export function createSingleFlight<T>() {
  const inFlight = new Map<string, Promise<T>>();

  return {
    /**
     * Runs `work`, or joins the run already under way for `key`.
     *
     * The cleanup is attached before the entry is recorded, which is safe
     * because a `finally` callback cannot run before the synchronous code
     * that follows it — so the delete can never outrun its own set.
     */
    run(key: string, work: () => Promise<T>): Promise<T> {
      const existing = inFlight.get(key);
      if (existing) return existing;

      const started = work().finally(() => {
        if (inFlight.get(key) === started) {
          inFlight.delete(key);
        }
      });
      inFlight.set(key, started);
      return started;
    },

    /** How many distinct pieces of work are running or queued. */
    get size(): number {
      return inFlight.size;
    },

    /** True when `key` is already running or queued. */
    has(key: string): boolean {
      return inFlight.has(key);
    },

    /**
     * Releases a key while its run is still going.
     *
     * A pause needs this: the run it killed is still in flight when the kill
     * lands, and a resume arriving before it settles would join the dying run
     * and silently do nothing. The cleanup in `run` is identity-guarded, so an
     * abandoned run finishing later cannot delete its replacement's entry.
     */
    forget(key: string): void {
      inFlight.delete(key);
    },

    /**
     * The run under way for `key`, if there is one, without releasing it.
     *
     * Read this before `forget` when the point is to wait for a run rather than
     * to escape it. A pause calls `forget` so a resume does not join the run it
     * is killing — but the run does not stop being in flight when the key goes,
     * and a job resumed in that window still needs it to be over before it can
     * safely start. Handing back the promise is what makes that wait possible;
     * without it the only handle on the old run is the one being dropped.
     */
    current(key: string): Promise<T> | undefined {
      return inFlight.get(key);
    },
  };
}

export type SingleFlight<T> = ReturnType<typeof createSingleFlight<T>>;

/**
 * Runs work on one resource one after another, in the order it arrived.
 *
 * Single-flight answers "is this the same work?" and joins it. This answers
 * the other half: different work on the same thing. A `/list` that changes a
 * playlist's monitoring mode while that playlist is still being listed is not
 * the same request (the key differs), so it never joined, and nothing kept it
 * from running beside the first one: two yt-dlp walks of one playlist, each
 * writing mappings and each setting the mode, with whichever finished last
 * deciding what the playlist ended up as. The owner's rule (2026-12-07) is
 * that the running listing finishes with the mode it arrived with, and the
 * new mode is applied by a second listing after it. This is that "after".
 *
 * A later run starts once the one before it has settled, whether that run
 * succeeded, failed or was stopped. Nothing here holds a semaphore slot while
 * it waits, so a run parked behind another does not take a slot from an
 * unrelated listing.
 */
export function createSequencer() {
  const tails = new Map<string, Promise<unknown>>();
  let waiting = 0;

  return {
    /** Runs `work` once every earlier run on `resource` has settled. */
    run<T>(resource: string, work: () => Promise<T>): Promise<T> {
      const previous = tails.get(resource);
      let started: Promise<T>;
      if (previous === undefined) {
        started = work();
      } else {
        waiting++;
        const settled = () => {
          waiting--;
          return work();
        };
        started = previous.then(settled, settled);
      }
      tails.set(resource, started);
      // Identity-guarded, like single-flight's cleanup: a run that finishes
      // after a later one queued behind it must not drop that later one.
      const release = () => {
        if (tails.get(resource) === started) tails.delete(resource);
      };
      started.then(release, release);
      return started;
    },

    /** True while something is running or queued on `resource`. */
    busy(resource: string): boolean {
      return tails.has(resource);
    },

    /** Runs parked behind another run on the same resource. */
    get waiting(): number {
      return waiting;
    },
  };
}

export type Sequencer = ReturnType<typeof createSequencer>;
