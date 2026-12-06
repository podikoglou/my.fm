import type { Session, UserSpec } from "./sim.ts";

const NAMES = [
  "amelia",
  "ben",
  "chiara",
  "dima",
  "elin",
  "frank",
  "greta",
  "hugo",
  "ines",
  "jonas",
  "kira",
  "liam",
  "maya",
  "niko",
  "opal",
  "priya",
  "quinn",
  "rosa",
  "sami",
  "theo",
  "ulrika",
  "vera",
  "wren",
  "xavi",
  "yuki",
  "zane",
  "ada",
  "bo",
  "cyrus",
  "dara",
  "emil",
  "freya",
  "gus",
  "hana",
  "iris",
  "juno",
  "kalle",
  "lena",
  "milo",
  "noor",
  "odin",
  "pia",
  "remy",
  "sana",
  "tomas",
  "uma",
  "vik",
  "wanda",
  "yara",
  "zoe",
];

const nameAt = (index: number): string =>
  index < NAMES.length ? (NAMES[index] ?? `user ${index}`) : `user ${index}`;

export const user = (index: number, ...sessions: Session[]): UserSpec => ({
  id: `u${index}`,
  name: nameAt(index),
  sessions,
});

/** 18:00 to 23:00 on a single weekend evening. */
export function oneEvening(): UserSpec[] {
  return [user(0, { start: 18 * 60, end: 23 * 60 })];
}

/** Three people listening at the same time after dinner. */
export function threeFriends(): UserSpec[] {
  return [
    user(0, { start: 19 * 60, end: 22 * 60 }),
    user(1, { start: 19 * 60 + 20, end: 22 * 60 + 40 }),
    user(2, { start: 20 * 60, end: 23 * 60 }),
  ];
}

/** Everyone in one timezone, same working day: the bursty case. */
export function officeHours(): UserSpec[] {
  return Array.from({ length: 20 }, (_, index) =>
    user(index, {
      start: 9 * 60 + (index % 4) * 5,
      end: 17 * 60 + (index % 3) * 5,
    }),
  );
}

/** Fifty accounts spread over the day, the way real sign-ups look. */
export function fiftySpread(): UserSpec[] {
  return Array.from({ length: 50 }, (_, index) => {
    const start = 6 * 60 + index * 17;
    const length = 60 + (index % 5) * 40;

    return user(index, {
      start,
      end: Math.min(start + length, 23 * 60 + 59),
    });
  });
}

/** Five people streaming all day: the steady floor of the scheduler. */
export function alwaysOn(): UserSpec[] {
  return Array.from({ length: 5 }, (_, index) =>
    user(index, { start: 0, end: 23 * 60 + 59 }),
  );
}

export const SCENARIOS: ReadonlyArray<{
  readonly key: string;
  readonly label: string;
  readonly build: () => UserSpec[];
}> = [
  { key: "1", label: "one evening", build: oneEvening },
  { key: "2", label: "three friends", build: threeFriends },
  { key: "3", label: "20 at 9-to-5", build: officeHours },
  { key: "4", label: "50 spread", build: fiftySpread },
  { key: "5", label: "5 always on", build: alwaysOn },
];
