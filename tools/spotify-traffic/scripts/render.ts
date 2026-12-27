import sharp from "sharp";

import type { Cells } from "tui";

/** Packed color values, as `tui`'s style table stores them. */
const DEFAULT_COLOR = -1;
const TRUE_COLOR = 0x1_00_00_00;
const CUBE = [0, 95, 135, 175, 215, 255];
const cubeLevel = (index: number): number => CUBE[index] ?? 0;

const BASIC = [
  0x00_00_00, 0x80_00_00, 0x00_80_00, 0x80_80_00, 0x00_00_80, 0x80_00_80, 0x00_80_80, 0xc0_c0_c0, 0x80_80_80,
  0xff_00_00, 0x00_ff_00, 0xff_ff_00, 0x00_00_ff, 0xff_00_ff, 0x00_ff_ff, 0xff_ff_ff,
];

const BACKGROUND = "#1e1e2e";
const FOREGROUND = "#cdd6f4";

const BOLD = 1;
const DIM = 2;
const ITALIC = 4;
const UNDERLINE = 8;
const INVERSE = 16;
const STRIKETHROUGH = 32;

const hex = (value: number): string => `#${value.toString(16).padStart(6, "0")}`;

function paletteColor(index: number): number {
  if (index < 16) {
    return BASIC[index] ?? 0;
  }

  if (index >= 232) {
    const level = 8 + (index - 232) * 10;

    return (level << 16) | (level << 8) | level;
  }

  const value = index - 16;

  return (cubeLevel(Math.floor(value / 36)) << 16) | (cubeLevel(Math.floor(value / 6) % 6) << 8) | cubeLevel(value % 6);
}

function resolveColor(packed: number, fallback: string): string {
  if (packed === DEFAULT_COLOR) {
    return fallback;
  }

  return hex(packed >= TRUE_COLOR ? packed & 0xff_ff_ff : paletteColor(packed));
}

const escapeXml = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export interface RenderOptions {
  readonly columns?: number;
  readonly rows?: number;
  readonly cellWidth?: number;
  readonly cellHeight?: number;
  readonly fontSize?: number;
  readonly padding?: number;
}

/**
 * Renders the cells a `tui` app drew into an SVG, then a PNG: the same
 * characters, colors and attributes a terminal would receive.
 */
export async function screenshot(
  cells: Cells,
  styles: {
    foregrounds: number[];
    backgrounds: number[];
    attributes: number[];
  },
  path: string,
  options: RenderOptions = {},
): Promise<void> {
  const cellWidth = options.cellWidth ?? 8.4;
  const cellHeight = options.cellHeight ?? 17;
  const fontSize = options.fontSize ?? 13.5;
  const padding = options.padding ?? 16;
  const width = cells.columns * cellWidth + padding * 2;
  const height = cells.rows * cellHeight + padding * 2;

  const parts: string[] = [];

  for (let row = 0; row < cells.rows; row++) {
    for (let column = 0; column < cells.columns; column++) {
      const at = row * cells.columns + column;
      const width = cells.widths[at] ?? 1;

      if (width === 0) {
        continue;
      }

      const styleId = cells.styles[at] ?? 0;
      const attributes = styles.attributes[styleId] ?? 0;
      const inverse = (attributes & INVERSE) !== 0;
      const foreground = resolveColor(styles.foregrounds[styleId] ?? DEFAULT_COLOR, FOREGROUND);
      const background = resolveColor(styles.backgrounds[styleId] ?? DEFAULT_COLOR, BACKGROUND);
      const fg = inverse ? background : foreground;
      const bg = inverse ? foreground : background;
      const x = padding + column * cellWidth;
      const y = padding + row * cellHeight;

      if (bg !== BACKGROUND) {
        parts.push(
          `<rect x="${x.toFixed(2)}" y="${y.toFixed(2)}" width="${(cellWidth * width).toFixed(2)}" height="${cellHeight.toFixed(2)}" fill="${bg}"/>`,
        );
      }

      const codePoint = cells.chars[at] ?? 0x20;
      const char = String.fromCodePoint(codePoint);

      if (char === " ") {
        continue;
      }

      // Full and half blocks are drawn as rectangles: a font leaves seams
      // between them, and screenshots of an area chart shouldn't have any.
      if (codePoint === 0x25_88 || codePoint === 0x25_84) {
        const top = codePoint === 0x25_88 ? y : y + cellHeight / 2;
        const tall = codePoint === 0x25_88 ? cellHeight : cellHeight / 2;

        parts.push(
          `<rect x="${x.toFixed(2)}" y="${top.toFixed(2)}" width="${(cellWidth * width).toFixed(2)}" height="${tall.toFixed(2)}" fill="${fg}"/>`,
        );
        continue;
      }

      const decorations: string[] = [];

      if ((attributes & UNDERLINE) !== 0) {
        decorations.push("underline");
      }

      if ((attributes & STRIKETHROUGH) !== 0) {
        decorations.push("line-through");
      }

      const weight = (attributes & BOLD) !== 0 ? ' font-weight="700"' : "";
      const italic = (attributes & ITALIC) !== 0 ? ' font-style="italic"' : "";
      const opacity = (attributes & DIM) !== 0 ? ' opacity="0.55"' : "";
      const decoration = decorations.length > 0 ? ` text-decoration="${decorations.join(" ")}"` : "";

      parts.push(
        `<text x="${x.toFixed(2)}" y="${(y + cellHeight * 0.78).toFixed(2)}" fill="${fg}"${weight}${italic}${opacity}${decoration} xml:space="preserve">${escapeXml(char)}</text>`,
      );
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="100%" height="100%" fill="${BACKGROUND}"/>
<g font-family="DejaVu Sans Mono, Liberation Mono, monospace" font-size="${fontSize}">${parts.join("")}</g>
</svg>`;

  await sharp(Buffer.from(svg)).png().toFile(path);
}
