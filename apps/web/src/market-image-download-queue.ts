export type MarketImagePriority = "normal" | "foreground";

/** Keep inexpensive list warming bounded without making an opened card wait
 * behind three occupied thumbnail slots. Only user-facing images use the extra slot. */
export function createMarketImageDownloadQueue(normalSlots = 3) {
  let active = 0;
  const foreground: Array<() => void> = [], normal: Array<() => void> = [];
  function drain() {
    while (active < normalSlots + 1 && foreground.length) foreground.shift()!();
    while (active < normalSlots && normal.length) normal.shift()!();
  }
  return async function run<T>(work: () => Promise<T>, priority: MarketImagePriority): Promise<T> {
    await new Promise<void>(resolve => {
      (priority === "foreground" ? foreground : normal).push(() => { active++; resolve(); });
      drain();
    });
    try { return await work(); }
    finally { active--; drain(); }
  };
}
