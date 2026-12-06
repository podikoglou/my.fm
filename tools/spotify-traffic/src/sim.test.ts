import { describe, expect, test } from "bun:test";

import { type UserSpec, simulate } from "./sim.ts";

const user = (sessions: UserSpec["sessions"], name = "u"): UserSpec => ({
  id: "u0",
  name,
  sessions,
});

const minutesWithRequests = (perMinute: readonly number[]): number[] =>
  perMinute.flatMap((count, minute) => (count > 0 ? [minute] : []));

describe("simulate", () => {
  test("polls an idle user every ten minutes", () => {
    const result = simulate({ users: [user([])] });
    const minutes = minutesWithRequests(result.perMinute);

    expect(minutes.slice(0, 4)).toEqual([0, 10, 20, 30]);
    expect(result.total).toBe(144);
    expect(result.users[0]?.activeRequests).toBe(0);
  });

  test("polls a listening user every three minutes", () => {
    const result = simulate({ users: [user([{ start: 0, end: 59 }])], minutes: 60 });

    expect(minutesWithRequests(result.perMinute)).toEqual(
      Array.from({ length: 20 }, (_, index) => index * 3),
    );
    expect(result.users[0]?.activeRequests).toBe(19);
  });

  test("drops back to ten minutes once the active window closes", () => {
    const result = simulate({ users: [user([{ start: 0, end: 8 }])], minutes: 120 });
    const minutes = minutesWithRequests(result.perMinute);

    // Active polling continues while `lastActiveAt` is fresh, twenty-one
    // minutes after the last play, then the next poll is ten minutes later.
    expect(minutes.slice(0, 12)).toEqual([0, 3, 6, 9, 12, 15, 18, 21, 24, 27, 30, 33]);
    expect(minutes.slice(12, 14)).toEqual([43, 53]);
    expect(minutes).not.toContain(36);
  });

  test("a 429 ends the tick and blocks every account", () => {
    const users = Array.from({ length: 10 }, (_, index) => ({
      id: `u${index}`,
      name: `u${index}`,
      sessions: [],
    }));

    const result = simulate({
      users,
      minutes: 60,
      quota: { enabled: true, maxRequestsPerTick: 2, retryAfterMinutes: 15 },
    });

    expect(result.events.slice(0, 3).map((event) => event.rejected)).toEqual([false, false, true]);
    expect(result.perMinute.slice(1, 15).every((count) => count === 0)).toBe(true);
    expect(result.blocks[0]).toEqual({ minute: 0, until: 15, retryAfterMinutes: 15 });
    expect(result.users.filter((stats) => stats.requests === 0).length).toBeGreaterThan(0);
  });

  test("peak, totals and per-hour buckets agree", () => {
    const result = simulate({ users: [user([{ start: 540, end: 1019 }])] });
    const hourly = result.perHour.reduce((sum, count) => sum + count, 0);

    expect(hourly).toBe(result.total);
    expect(result.peak.count).toBe(1);
    expect(result.activeUserMinutes).toBe(480);
  });
});
