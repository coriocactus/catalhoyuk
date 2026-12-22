// Keeps a row that fails to draw from ending Pi. Pi catches a renderer that throws, and draws the
// row itself, but not a component that throws as it is drawn: that ends the process. Each
// extension loads its own copy of this module, so it keeps no state: a row holds its Guard.
import { VERSION } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, truncateToWidth } from "@earendil-works/pi-tui";

const reason = (error: unknown) =>
  stripTerminalSequences(error instanceof Error ? error.message : String(error))
    .replace(/\s+/gu, " ")
    .trim();

/**
 * What an extension's rows report failures to. It tells of the first alone: a row that fails can
 * fail in every frame.
 */
export function drawingFailed(tell: (message: string) => void): (error: unknown) => void {
  let told = false;
  return (error) => {
    if (told) {
      return;
    }
    told = true;
    tell(
      `Pi ${VERSION}: a row could not be drawn, so it may be out of date: ${reason(error)}. Run npm run verify in ~/.pi/agent/extensions.`,
    );
  };
}

/**
 * Draws one row. A drawing that throws is reported, and the lines last drawn at that width stay,
 * or without any, a line says why there are none. The next frame draws the row again, so one that
 * failed for a moment, as while a session is replaced, comes back by itself.
 */
export class Guard {
  private readonly failed: (error: unknown) => void;
  private drawn?: { width: number; lines: string[] };

  constructor(failed: (error: unknown) => void) {
    this.failed = failed;
  }

  lines(width: number, draw: () => string[]): string[] {
    try {
      const lines = draw();
      this.drawn = { width, lines };
      return lines;
    } catch (error) {
      this.failed(error);
      return this.drawn?.width === width
        ? this.drawn.lines
        : [truncateToWidth(`Row not drawn: ${reason(error)}`, width)];
    }
  }
}
