import type { Theme } from "tui";

/**
 * Monochrome ramp: every state is brightness or inversion, never hue.
 * Surfaces are the terminal's background so the app sits flush in it.
 */
export const theme: Theme = {
  primary: { fg: "#cdd6f4" },
  success: { fg: "#a6adc8" },
  destructive: { fg: "#1e1e2e", bg: "#cdd6f4" },
  muted: { fg: "#6c7086" },
  highlight: { fg: "#cdd6f4", bg: "#313244" },
  selected: { fg: "#1e1e2e", bg: "#cdd6f4" },
  code: { fg: "#a6adc8" },
  link: { fg: "#cdd6f4", underline: true },
  heading: { fg: "#cdd6f4", bold: true },
  border: { fg: "#6c7086" },
  match: { fg: "#1e1e2e", bg: "#cdd6f4" },
};
