export const hhmm = (minute: number): string => {
  const wrapped = ((Math.round(minute) % 1440) + 1440) % 1440;
  const hours = Math.floor(wrapped / 60);
  const minutes = wrapped % 60;

  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
};

/** Accepts `18`, `1800`, `18:30`, `9.30`. */
export function parseTime(value: string): number | null {
  const match = /^(\d{1,2})(?:[:.]?(\d{2}))?$/.exec(value.trim());

  if (!match) {
    return null;
  }

  const hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);

  if (hours > 24 || minutes > 59) {
    return null;
  }

  const total = hours * 60 + minutes;

  return total >= 0 && total < 1440 ? total : null;
}

export const count = (value: number): string =>
  Math.round(value).toLocaleString("en-US");

export const decimal = (value: number, digits = 1): string =>
  Number.isFinite(value) ? value.toFixed(digits) : "0.0";

export function duration(minutes: number): string {
  if (minutes < 60) {
    return `${Math.round(minutes)} min`;
  }

  const hours = Math.floor(minutes / 60);
  const rest = Math.round(minutes % 60);

  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}
