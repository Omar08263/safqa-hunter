import { describe, expect, it } from 'vitest';
import { sinkTarget } from '../src/sink.ts';
import { SHARD_STORES } from '../src/config.ts';

// Second write shard (2026-12-02): the heaviest catalogues write to the sutoor shard (own daily
// budget) so the main site budget stays reserved for hot deals. Routing must be exact: a shard
// store with no shard token falls back to the main API (never silently dropped).
const cfg = { api: 'https://main.example', token: 'main-tok', shardApi: 'https://shard.example', shardToken: 'shard-tok' };

describe('sinkTarget — per-store write routing', () => {
  it('routes shard stores to the shard API with the shard token', () => {
    for (const s of ['noon', 'amazon-eg', 'azzam', 'wayup']) {
      expect(sinkTarget(s, cfg)).toEqual({ api: 'https://shard.example', token: 'shard-tok' });
    }
  });
  it('routes every other store to the main API', () => {
    for (const s of ['kimo', 'btech', 'jumia', 'dream2000', 'sigma']) {
      expect(sinkTarget(s, cfg)).toEqual({ api: 'https://main.example', token: 'main-tok' });
    }
  });
  it('falls back to main when the shard token is not configured', () => {
    expect(sinkTarget('noon', { ...cfg, shardToken: '' })).toEqual({ api: 'https://main.example', token: 'main-tok' });
  });
  it('shard set is exactly the four heaviest catalogues', () => {
    expect([...SHARD_STORES].sort()).toEqual(['amazon-eg', 'azzam', 'noon', 'wayup']);
  });
});
