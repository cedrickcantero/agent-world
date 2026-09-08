import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    // Pinned, and deliberately NOT UTC. Several things in this client are about local calendar
    // days rather than instants (perDay's buckets and whenLabel's dates in historyData.ts), and
    // under TZ=UTC a local implementation and a UTC one are the same program: every assertion
    // about "the local day" passes against either. That is not hypothetical, it is how the
    // toISOString bucketing bug survived its own regression test -- all four perDay tests were
    // green against the broken version on a UTC runner. Pinning an offset zone here means the
    // suite asks the real question on a developer's machine and on CI alike, whatever TZ the
    // shell around it happens to set. Asia/Manila is UTC+8 year round: no daylight saving, so a
    // test that reasons about the offset cannot drift into a different answer in October.
    env: { TZ: 'Asia/Manila' },
  },
});
