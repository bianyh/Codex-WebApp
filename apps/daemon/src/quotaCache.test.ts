import { expect, it, vi } from "vitest";
import { QuotaCache } from "./quotaCache.js";

it("serves local snapshots, shares concurrent refreshes and keeps the last success", async () => {
  const load = vi.fn().mockResolvedValueOnce({ rateLimits: { primary: { usedPercent: 31 } } }).mockRejectedValue(new Error("secret"));
  const cache = new QuotaCache(load);
  expect(cache.read().entries).toEqual([]);
  expect(load).not.toHaveBeenCalled();
  const first = cache.refresh();
  expect(cache.refresh()).toBe(first);
  expect(cache.read().refreshing).toBe(true);
  await first;
  const saved = cache.read();
  expect(saved.entries[0]?.primary?.usedPercent).toBe(31);
  expect(load).toHaveBeenCalledTimes(1);
  await cache.refresh();
  expect(cache.read()).toMatchObject(saved);
  expect(cache.read().error).toContain("上次");
  expect(load).toHaveBeenCalledTimes(2);
});

it("discards an older login's late reply", async () => {
  const cache = new QuotaCache(async () => ({ rateLimits: { primary: { usedPercent: 77 } } }));
  const pending = cache.refresh();
  cache.clear();
  await pending;
  expect(cache.read()).toEqual({ available: false, entries: [], refreshing: false });
});
