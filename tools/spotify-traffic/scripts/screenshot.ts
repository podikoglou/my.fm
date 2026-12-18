import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { createTestApp } from "tui";

import { createTrafficApp } from "../src/app.ts";
import { count, hhmm } from "../src/format.ts";
import { screenshot } from "./render.ts";

const OUT = process.env.SHOT_DIR ?? "/tmp/opencode/spotify-traffic";

mkdirSync(OUT, { recursive: true });

interface Shot {
  readonly name: string;
  readonly keys: readonly string[];
  readonly caption: string;
}

const SHOTS: readonly Shot[] = [
  { name: "01-one-evening", keys: [], caption: "one user, one 5h session" },
  { name: "02-three-friends", keys: ["2"], caption: "three friends listening in the evening" },
  { name: "03-office-hours", keys: ["3"], caption: "20 users, all in the same 9-to-5 window" },
  { name: "04-fifty-spread", keys: ["4"], caption: "50 users spread across the day" },
  { name: "05-always-on", keys: ["5"], caption: "5 users listening all day" },
  { name: "06-quota", keys: ["3", "p", "p"], caption: "20 users with a 2 calls per five minutes limit" },
  { name: "07-new-user", keys: ["A"], caption: "add user dialog" },
];

for (const shot of SHOTS) {
  const { options, state } = createTrafficApp({ onQuit: () => {} });
  const app = createTestApp({ ...options, columns: 120, rows: 40 });

  app.settle();

  for (const key of shot.keys) {
    app.press(key);
    app.settle();
  }

  const path = join(OUT, `${shot.name}.png`);

  await screenshot(app.frame.cells, app.frame.styles, path);

  const calls = count(state.result.total);
  const peak = `${state.result.peak.count}/min at ${hhmm(state.result.peak.minute)}`;
  const blocks = state.result.blocks.length;

  console.log(
    `${shot.name.padEnd(18)} ${calls.padStart(7)} calls/day   peak ${peak.padEnd(18)} 429s ${blocks}   ${shot.caption}`,
  );
}

console.log(`\n${SHOTS.length} screenshots written to ${OUT}`);
