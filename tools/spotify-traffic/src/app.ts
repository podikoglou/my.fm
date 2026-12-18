import {
  type AppOptions,
  type Frame,
  type Key,
  type StyleInput,
  center,
  Dialog,
  fill,
  Input,
  runApp,
  setCell,
  text,
} from "tui";

import { count, decimal, hhmm, parseTime } from "./format.ts";
import { SCENARIOS } from "./scenarios.ts";
import { type QuotaModel, type SimResult, type UserSpec, simulate } from "./sim.ts";
import { theme } from "./theme.ts";

const MINUTES = 1440;
const GRID_ROWS = 24;
const GRID_COLS = 60;
const SESSION_STEP = 15;
const MIN_SESSION = 15;
const MAX_SESSION = 6 * 60;
const QUOTA_LEVELS = [0, 1, 2, 3, 4] as const;
const QUOTA_RETRY_MINUTES = 15;
const HOUR_COLUMNS = 3;
const REQUEST_WIDTH = 7;

export interface AddUserDialog {
  name: string;
  start: string;
  end: string;
  error: string | null;
}

export interface AppState {
  users: UserSpec[];
  selected: number;
  cursorMinute: number;
  sessionLength: number;
  quotaIndex: number;
  dialog: AddUserDialog | null;
  nextUserId: number;
  scenario: string;
  result: SimResult;
}

export interface TrafficApp {
  readonly options: AppOptions;
  readonly state: AppState;
}

const quotaOf = (index: number): QuotaModel => {
  const level = QUOTA_LEVELS[index] ?? 0;

  return level === 0
    ? {
        enabled: false,
        maxRequestsPerWindow: Number.POSITIVE_INFINITY,
        windowMinutes: 5,
        retryAfterMinutes: QUOTA_RETRY_MINUTES,
      }
    : {
        enabled: true,
        maxRequestsPerWindow: level,
        windowMinutes: 5,
        retryAfterMinutes: QUOTA_RETRY_MINUTES,
      };
};

const quotaLabel = (index: number): string => {
  const level = QUOTA_LEVELS[index] ?? 0;

  return level === 0 ? "no limit" : `${level} per 5 min, then blocked ${QUOTA_RETRY_MINUTES}m`;
};

function createState(): AppState {
  const users = SCENARIOS[0]?.build() ?? [];

  return {
    users,
    selected: 0,
    cursorMinute: 18 * 60,
    sessionLength: 120,
    quotaIndex: 0,
    dialog: null,
    nextUserId: users.length,
    scenario: SCENARIOS[0]?.label ?? "",
    result: simulate({ users, minutes: MINUTES }),
  };
}

function recompute(state: AppState): void {
  state.result = simulate({ users: state.users, minutes: MINUTES, quota: quotaOf(state.quotaIndex) });
}

function rightText(frame: Frame, y: number, value: string, style: StyleInput): void {
  text(frame, Math.max(0, frame.rect.columns - value.length - 1), y, value, style);
}

const selectedUser = (state: AppState): UserSpec | undefined => state.users[state.selected];

function addSession(state: AppState): void {
  const user = selectedUser(state);

  if (!user) {
    return;
  }

  const start = state.cursorMinute;
  const end = Math.min(start + state.sessionLength, MINUTES - 1);
  const sessions = [...user.sessions, { start, end }].sort((a, b) => a.start - b.start);

  state.users[state.selected] = { ...user, sessions };
  recompute(state);
}

function removeSession(state: AppState): void {
  const user = selectedUser(state);

  if (!user || user.sessions.length === 0) {
    return;
  }

  const at = user.sessions.findIndex(
    (session) => state.cursorMinute >= session.start && state.cursorMinute <= session.end,
  );

  const index = at >= 0 ? at : user.sessions.length - 1;

  state.users[state.selected] = {
    ...user,
    sessions: user.sessions.filter((_, position) => position !== index),
  };
  recompute(state);
}

function deleteUser(state: AppState): void {
  if (state.users.length === 0) {
    return;
  }

  state.users.splice(state.selected, 1);
  state.selected = Math.max(0, Math.min(state.selected, state.users.length - 1));
  recompute(state);
}

function applyScenario(state: AppState, index: number): void {
  const scenario = SCENARIOS[index];

  if (!scenario) {
    return;
  }

  state.users = scenario.build();
  state.selected = 0;
  state.nextUserId = state.users.length;
  state.scenario = scenario.label;
  recompute(state);
}

function submitDialog(state: AppState): void {
  const dialog = state.dialog;

  if (!dialog) {
    return;
  }

  const start = parseTime(dialog.start);
  const end = parseTime(dialog.end);

  if (start === null || end === null) {
    dialog.error = "times look like 18:00";

    return;
  }

  if (end <= start) {
    dialog.error = "end must be after start";

    return;
  }

  const name = dialog.name.trim() || `user ${state.nextUserId + 1}`;
  const id = `u${state.nextUserId}`;

  state.nextUserId += 1;
  state.users = [...state.users, { id, name, sessions: [{ start, end }] }];
  state.selected = state.users.length - 1;
  state.dialog = null;
  recompute(state);
}

function openDialog(state: AppState): void {
  state.dialog = {
    name: "",
    start: hhmm(state.cursorMinute),
    end: hhmm(Math.min(state.cursorMinute + state.sessionLength, MINUTES - 1)),
    error: null,
  };
}

interface Layout {
  gridX: number;
  gridTop: number;
  userX: number;
  stripX: number;
  stripCols: number;
  userRows: number;
  footerRow: number;
}

function layoutOf(frame: Frame): Layout {
  const { columns, rows } = frame.rect;
  const gridX = HOUR_COLUMNS + 2;
  const userX = gridX + GRID_COLS + 2;

  return {
    gridX,
    gridTop: 3,
    userX,
    stripX: userX + 13,
    stripCols: Math.max(8, columns - userX - 13 - REQUEST_WIDTH),
    userRows: GRID_ROWS,
    footerRow: rows - 2,
  };
}

function shade(count: number): number {
  if (count <= 0) {
    return 0x20;
  }

  if (count <= 2) {
    return 0x25_91;
  }

  if (count <= 6) {
    return 0x25_92;
  }

  if (count <= 14) {
    return 0x25_93;
  }

  return 0x25_88;
}

function drawGrid(frame: Frame, state: AppState, layout: Layout): void {
  const { perMinute } = state.result;
  const muted = frame.theme.muted;
  const cursorHour = Math.floor(state.cursorMinute / 60);
  const cursorMinute = state.cursorMinute % 60;
  const style = frame.styles.style(frame.theme.primary);
  const cursorStyle = frame.styles.style(frame.theme.selected);
  const railStyle = frame.styles.style(muted);

  for (let hour = 0; hour < GRID_ROWS; hour++) {
    const y = layout.gridTop + hour;

    text(frame, 0, y, String(hour).padStart(2, "0"), muted);
    setCell(frame.cells, layout.gridX - 1, y, 0x25_02, railStyle);

    for (let minute = 0; minute < GRID_COLS; minute++) {
      const value = perMinute[hour * 60 + minute] ?? 0;

      if (hour === cursorHour && minute === cursorMinute) {
        setCell(frame.cells, layout.gridX + minute, y, value > 0 ? shade(value) : 0x25_91, cursorStyle);
        continue;
      }

      if (value > 0) {
        setCell(frame.cells, layout.gridX + minute, y, shade(value), style);
      }
    }
  }

  const axisRow = layout.gridTop + GRID_ROWS;

  text(frame, 0, axisRow, "min", muted);

  for (let minute = 0; minute < GRID_COLS; minute += 10) {
    text(frame, layout.gridX + minute, axisRow, String(minute), muted);
  }

  text(frame, layout.gridX + GRID_COLS - 2, axisRow, "59", muted);
}

function drawUsers(frame: Frame, state: AppState, layout: Layout): void {
  const { result } = state;
  const muted = frame.theme.muted;

  const hovered =
    frame.pointer.y >= layout.gridTop && frame.pointer.y < layout.gridTop + layout.userRows
      ? frame.pointer.y - layout.gridTop + listOffset(state, layout)
      : -1;

  text(frame, layout.userX, 2, "users", muted);
  text(frame, layout.stripX, 2, "listening", muted);
  rightText(frame, 2, "req/day", muted);

  const offset = listOffset(state, layout);
  const visible = state.users.slice(offset, offset + layout.userRows);
  const requestRight = frame.rect.columns - 1;

  visible.forEach((user, index) => {
    const position = offset + index;
    const y = layout.gridTop + index;
    const isSelected = position === state.selected;

    const rowStyle = isSelected
      ? frame.theme.primary
      : position === hovered
        ? frame.theme.highlight
        : frame.theme.success;

    if (isSelected || position === hovered) {
      const background = frame.styles.style(isSelected ? frame.theme.highlight : { bg: "#313244" });

      for (let x = layout.userX - 1; x < frame.rect.columns; x++) {
        setCell(frame.cells, x, y, 0x20, background);
      }
    }

    text(frame, layout.userX, y, isSelected ? ">" : " ", rowStyle);
    text(frame, layout.userX + 2, y, user.name.slice(0, 10), rowStyle);

    for (let column = 0; column < layout.stripCols; column++) {
      const start = (column * MINUTES) / layout.stripCols;
      const end = ((column + 1) * MINUTES) / layout.stripCols;
      let covered = 0;

      for (const session of user.sessions) {
        const from = Math.max(start, session.start);
        const to = Math.min(end, session.end + 1);

        if (to > from) {
          covered += to - from;
        }
      }

      if (covered <= 0) {
        continue;
      }

      const glyph = covered / (end - start) >= 0.5 ? 0x25_88 : 0x25_84;

      setCell(
        frame.cells,
        layout.stripX + column,
        y,
        glyph,
        frame.styles.style(isSelected || position === hovered ? frame.theme.primary : muted),
      );
    }

    const stats = result.users[position];
    const value = stats ? count(stats.requests) : "0";

    text(frame, requestRight - value.length, y, value, rowStyle);
  });
}

function listOffset(state: AppState, layout: Layout): number {
  return Math.max(
    0,
    Math.min(state.selected - Math.floor(layout.userRows / 2), state.users.length - layout.userRows),
  );
}

function drawSummary(frame: Frame, state: AppState): void {
  const { result } = state;
  const quota = result.blocks.length === 0 ? "no 429s" : `${result.blocks.length} 429 blocks`;
  const blocked = result.blockedMinutes > 0 ? `   ${count(result.blockedMinutes)} min blocked` : "";
  const penalty = result.penaltyLevel > 0 ? `   penalty ${result.penaltyLevel}` : "";

  text(
    frame,
    1,
    1,
    `${count(result.total)} calls/day   ${result.peak.count} peak/min   ${decimal(result.averageUpdateLag)}m avg update lag   ${count(result.maxUpdateLag)}m worst   ${quota}${blocked}${penalty}`,
    frame.theme.primary,
  );
}

function drawLegend(frame: Frame, state: AppState): void {
  text(
    frame,
    1,
    2,
    `one cell = one minute, one row = one hour   cursor ${hhmm(state.cursorMinute)}`,
    frame.theme.muted,
  );
}

function drawNotes(frame: Frame, layout: Layout): void {
  const axisRow = layout.gridTop + GRID_ROWS;

  const lines = [
    "how the scheduler spends calls",
    "every cron tick can make at most one spotify call. the most overdue",
    "account wins; active users rise faster because they poll every 5 min",
    "and inactive users every 30 min. a 429 blocks every account until",
    "retry-after, then raises a penalty that stretches cadences and spaces attempts.",
  ];

  lines.forEach((line, index) => {
    text(frame, 1, axisRow + 2 + index, line, index === 0 ? frame.theme.muted : frame.theme.success);
  });
}

function drawFooter(frame: Frame, state: AppState, layout: Layout): void {
  text(
    frame,
    1,
    layout.footerRow,
    "up/down user   left/right time   a session   A new user   x drop session   d delete user   p quota",
    frame.theme.muted,
  );

  text(
    frame,
    1,
    layout.footerRow + 1,
    `[ ] session length   1-5 presets   q quit        quota: ${quotaLabel(state.quotaIndex)}`,
    frame.theme.muted,
  );
}

function drawAddUser(frame: Frame, state: AppState): void {
  const dialog = state.dialog;

  if (!dialog) {
    return;
  }

  const box = center(frame.rect, Math.min(56, frame.rect.columns - 4), 11);

  Dialog.Root(
    frame,
    {
      open: true,
      title: " new user ",
      onOpenChange: (open) => {
        if (!open) {
          state.dialog = null;
        }
      },
    },
    (root) => {
      Dialog.Content(root, box, (content) => {
        const inner = content.rect;
        const labelX = inner.x + 2;
        const fieldX = inner.x + 10;
        const fieldColumns = Math.max(6, inner.columns - 12);

        const field = (
          label: string,
          id: string,
          value: string,
          onChange: (next: string) => void,
          y: number,
        ) => {
          text(frame, labelX, y, label, frame.theme.muted);
          Input.Root(
            frame,
            { id, value, onValueChange: onChange, onSubmit: () => submitDialog(state) },
            (input) => Input.Field(input, { x: fieldX, y, columns: fieldColumns, rows: 1 }),
          );
        };

        field("name", "name", dialog.name, (next) => (dialog.name = next), inner.y + 1);
        field("start", "start", dialog.start, (next) => (dialog.start = next), inner.y + 3);
        field("end", "end", dialog.end, (next) => (dialog.end = next), inner.y + 5);

        text(
          frame,
          labelX,
          inner.y + 7,
          dialog.error ?? "enter save   tab next   esc cancel",
          dialog.error ? frame.theme.destructive : frame.theme.muted,
        );
      });
    },
  );
}

function draw(frame: Frame, state: AppState): void {
  if (frame.rect.columns < 84 || frame.rect.rows < 34) {
    text(frame, 0, 0, "needs a terminal of at least 84x34", frame.theme.destructive);

    return;
  }

  const layout = layoutOf(frame);

  text(frame, 1, 0, "spotify scheduler traffic", frame.theme.heading);
  rightText(frame, 0, state.scenario, frame.theme.muted);

  drawSummary(frame, state);
  drawLegend(frame, state);
  drawGrid(frame, state, layout);
  drawUsers(frame, state, layout);
  drawNotes(frame, layout);
  drawFooter(frame, state, layout);

  if (state.dialog) {
    fill(frame.cells, frame.rect, 0);
    drawAddUser(frame, state);
  }
}

function handleMouse(state: AppState, frame: Frame, key: Key): boolean {
  const mouse = key.mouse;

  if (!mouse) {
    return false;
  }

  const layout = layoutOf(frame);
  const wheel = mouse.action === "scroll-up" ? -1 : mouse.action === "scroll-down" ? 1 : 0;

  if (wheel !== 0) {
    state.cursorMinute = Math.max(0, Math.min(MINUTES - 1, state.cursorMinute + wheel * SESSION_STEP));

    return true;
  }

  if (mouse.action !== "press" && mouse.action !== "drag") {
    return false;
  }

  if (mouse.x >= layout.userX && mouse.y >= layout.gridTop && mouse.y < layout.gridTop + layout.userRows) {
    const index = listOffset(state, layout) + (mouse.y - layout.gridTop);

    if (index >= 0 && index < state.users.length) {
      state.selected = index;

      return true;
    }
  }

  if (
    mouse.x >= layout.gridX &&
    mouse.x < layout.gridX + GRID_COLS &&
    mouse.y >= layout.gridTop &&
    mouse.y < layout.gridTop + GRID_ROWS
  ) {
    const hour = mouse.y - layout.gridTop;
    const minute = Math.round(((mouse.x - layout.gridX) / (GRID_COLS - 1)) * (GRID_COLS - 1));

    state.cursorMinute = Math.max(0, Math.min(MINUTES - 1, hour * 60 + minute));

    return true;
  }

  return false;
}

function handleKey(state: AppState, frame: Frame, key: Key, onQuit: () => void): boolean {
  if (key.name === "mouse") {
    return handleMouse(state, frame, key);
  }

  if (state.dialog) {
    return false;
  }

  switch (key.name === "char" ? key.text : key.name) {
    case "q":
      onQuit();

      return true;
    case "up":
      if (state.users.length > 0) {
        state.selected = Math.max(0, state.selected - 1);
      }

      return true;
    case "down":
      if (state.users.length > 0) {
        state.selected = Math.min(state.users.length - 1, state.selected + 1);
      }

      return true;
    case "left":
      state.cursorMinute = Math.max(0, state.cursorMinute - (key.shift ? 60 : SESSION_STEP));

      return true;
    case "right":
      state.cursorMinute = Math.min(MINUTES - 1, state.cursorMinute + (key.shift ? 60 : SESSION_STEP));

      return true;
    case "a":
      addSession(state);

      return true;
    case "A":
      openDialog(state);

      return true;
    case "x":
      removeSession(state);

      return true;
    case "d":
      deleteUser(state);

      return true;
    case "[":
      state.sessionLength = Math.max(MIN_SESSION, state.sessionLength - SESSION_STEP);

      return true;
    case "]":
      state.sessionLength = Math.min(MAX_SESSION, state.sessionLength + SESSION_STEP);

      return true;
    case "p":
      state.quotaIndex = (state.quotaIndex + 1) % QUOTA_LEVELS.length;
      recompute(state);

      return true;
    default:
      break;
  }

  const preset = SCENARIOS.findIndex((scenario) => scenario.key === key.text);

  if (preset >= 0) {
    applyScenario(state, preset);

    return true;
  }

  return false;
}

export function createTrafficApp(options?: { onQuit?: () => void }): TrafficApp {
  const state = createState();
  const onQuit = options?.onQuit ?? (() => process.exit(0));

  return {
    state,
    options: {
      theme,
      mouse: true,
      view: (frame) => draw(frame, state),
      keys: (key, frame) => handleKey(state, frame, key, onQuit),
    },
  };
}

if (import.meta.main) {
  runApp(createTrafficApp().options);
}
