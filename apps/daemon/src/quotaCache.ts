import { quotasFromRaw } from "./runtimeMapping.js";
import type { RuntimeInventory } from "./types.js";

type Quotas = RuntimeInventory["quotas"];

export class QuotaCache {
  private value: Quotas = { available: false, entries: [] };
  private pending?: Promise<void>;
  private generation = 0;

  constructor(private readonly load: () => Promise<unknown>) {}

  read(): Quotas {
    return { ...this.value, refreshing: Boolean(this.pending) };
  }

  clear() {
    this.generation++;
    this.pending = undefined;
    this.value = { available: false, entries: [] };
  }

  refresh() {
    if (this.pending) return this.pending;
    const generation = this.generation;
    this.pending = Promise.resolve().then(this.load).then(raw => {
      if (generation !== this.generation) return;
      const result = quotasFromRaw(raw);
      if (!result.entries.length) throw new Error("No quota data");
      this.value = { ...result, updatedAt: Date.now() };
    }).catch(() => {
      if (generation === this.generation) this.value = { ...this.value,
        error: this.value.updatedAt ? "更新失败，仍显示上次成功查询的额度" : "暂时无法查询官方额度，请检查登录状态或稍后重试" };
    }).finally(() => {
      if (generation === this.generation) this.pending = undefined;
    });
    return this.pending;
  }
}
