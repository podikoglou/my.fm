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
  test("polls an idle user every thirty minutes", () => {
    const result = simulate({ users: [user([])] });
    const minutes = minutesWithRequests(result.perMinute);

    expect(minutes.slice(0, 4)).toEqual([0, 30, 60, 90]);
    expect(result.total).toBe(48);
    expect(result.users[0]?.activeRequests).toBe(0);
  });

  test("polls a listening user every five minutes", () => {
    const result = simulate({ users: [user([{ start: 0, end: 59 }])], minutes: 60 });

    expect(minutesWithRequests(result.perMinute)).toEqual(
      Array.from({ length: 12 }, (_, index) => index * 5),
    );
    expect(result.users[0]?.activeRequests).toBe(11);
  });

  test("drops back to thirty minutes once the active window closes", () => {
    const result = simulate({ users: [user([{ start: 0, end: 8 }])], minutes: 120 });
    const minutes = minutesWithRequests(result.perMinute);

    // The active window ends after the twenty-minute poll. The inactive
    // cadence is then measured from that poll, not from the last play.
    expect(minutes).toEqual([0, 5, 10, 15, 20, 50, 80, 110]);
  });

  test("a 429 ends the tick and blocks every account", () => {
    const users = Array.from({ length: 10 }, (_, index) => ({
      id: `u${index}`,
      name: `u${index}`,
      sessions: [],
    }));

    const result = simulate({
      users,
      minutes: 20,
      quota: { enabled: true, maxRequestsPerWindow: 2, windowMinutes: 5, retryAfterMinutes: 15 },
    });

    expect(result.events.slice(0, 3).map((event) => event.rejected)).toEqual([false, false, true]);
    expect(result.perMinute.slice(3, 17).every((count) => count === 0)).toBe(true);
    expect(result.blocks[0]).toEqual({ minute: 2, until: 17, retryAfterMinutes: 15 });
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
