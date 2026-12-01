/**
 * Files this server is in the middle of holding or splitting, so the two
 * never overlap: a split registers its chapters first and completes the
 * parent last, and a hold landing in between leaves live chapters under a
 * parent on hold (a later Split then registers them all again).
 *
 * Each route checks and marks synchronously, before its first await, so a
 * request arriving meanwhile always sees the mark. In memory: a restart
 * forgets them, as it forgets a split's progress.
 */
const holding = new Set<number>();
const splitting = new Set<number>();

export const fileLocks = {
  holding: (fileId: number) => holding.has(fileId),
  splitting: (fileId: number) => splitting.has(fileId),

  /** Marks the file as being held until `done` is called. */
  hold(fileId: number): () => void {
    holding.add(fileId);
    return () => holding.delete(fileId);
  },

  /** Marks a split request for the file as under way until `done` is called. */
  split(fileId: number): () => void {
    splitting.add(fileId);
    return () => splitting.delete(fileId);
  },
};
