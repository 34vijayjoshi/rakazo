import { describe, expect, it } from "vitest";
import { fetchThroughProxy, proxiedFetchCacheSize } from "./proxy-dispatcher.js";

describe("fetchThroughProxy bounded LRU cache", () => {
  it("caps cached proxy dispatchers at 64 entries to prevent unbounded RAM growth", () => {
    for (let i = 0; i < 80; i += 1) {
      fetchThroughProxy(`http://127.0.0.1:${20_000 + i}`);
    }
    expect(proxiedFetchCacheSize()).toBeLessThanOrEqual(64);
  });
});
