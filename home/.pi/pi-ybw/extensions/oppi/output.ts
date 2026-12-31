/**
 * Output shaping: what a terminal would show, cut so the model keeps both the start
 * and the end of a long result, with line numbers that match the whole output.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";

const countNewlines = (text: string): number => {
  let count = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) count++;
  return count;
};

/** Lines as a terminal counts them: a trailing newline does not start another line. */
export function countLines(text: string): number {
  return text === "" ? 0 : countNewlines(text) + (text.endsWith("\n") ? 0 : 1);
}

/**
 * Keep what a terminal shows: the text after the last carriage return on each line, so
 * progress bars collapse to their final frame.
 */
export function collapseCarriageReturns(text: string): string {
  if (!text.includes("\r")) return text;
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => {
      const frames = line.split("\r");
      for (let i = frames.length - 1; i >= 0; i--) if (frames[i] !== "") return frames[i];
      return "";
    })
    .join("\n");
}

/** Lines in a file, counted in fixed-size chunks so a huge output costs no memory. */
export function countFileLines(file: string): number {
  const fd = openSync(file, "r");
  const buffer = Buffer.alloc(64 * 1024);
  let lines = 0;
  let size = 0;
  let lastByte = -1;
  try {
    for (;;) {
      const read = readSync(fd, buffer, 0, buffer.length, null);
      if (read <= 0) break;
      size += read;
      for (let i = 0; i < read; i++) if (buffer[i] === 10) lines++;
      lastByte = buffer[read - 1];
    }
  } finally {
    closeSync(fd);
  }
  return size === 0 ? 0 : lines + (lastByte === 10 ? 0 : 1);
}

export interface Truncation {
  text: string;
  truncated: boolean;
}

interface MarkerInput {
  omitted: number;
  unit: "chars" | "bytes";
  firstOmitted: number;
  lastOmitted: number;
  totalLines: number;
  fullPath?: string;
}

function marker({ omitted, unit, firstOmitted, lastOmitted, totalLines, fullPath }: MarkerInput): string {
  const where = fullPath
    ? ` Full output (${totalLines} lines): ${fullPath}. Search it with grep -n PATTERN ${fullPath}, or print a range with sed -n 'START,ENDp' ${fullPath}.`
    : "";
  return `[... ${omitted} ${unit} omitted (lines ${firstOmitted}-${lastOmitted} of ${totalLines}).${where} ...]\n`;
}

/**
 * Cut `text` to about `limit` characters, keeping the first third and the last two thirds
 * on line boundaries (inside a single very long line when there is no boundary near), with a
 * marker in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): Truncation {
  if (text.length <= limit) return { text, truncated: false };

  const headBudget = Math.floor(limit / 3);
  const tailBudget = limit - headBudget;

  let headEnd = text.lastIndexOf("\n", headBudget - 1) + 1;
  if (headEnd <= 0) headEnd = headBudget;

  let tailStart = text.indexOf("\n", text.length - tailBudget);
  if (tailStart < 0 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
  else tailStart += 1;

  if (tailStart <= headEnd) return { text, truncated: false };

  const head = text.slice(0, headEnd);
  const tail = text.slice(tailStart);
  const totalLines = countLines(text);
  const firstOmitted = Math.min(totalLines, countLines(head) + 1);
  const tailFirstLine = countNewlines(text.slice(0, tailStart)) + 1;
  const note = marker({
    omitted: tailStart - headEnd,
    unit: "chars",
    firstOmitted,
    lastOmitted: Math.min(totalLines, Math.max(firstOmitted, tailFirstLine - 1)),
    totalLines,
    fullPath,
  });

  return { text: head + (head.endsWith("\n") ? "" : "\n") + note + tail, truncated: true };
}

function readRange(file: string, start: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  const fd = openSync(file, "r");
  try {
    let offset = 0;
    while (offset < length) {
      const read = readSync(fd, buffer, offset, length - offset, start + offset);
      if (read <= 0) break;
      offset += read;
    }
    return offset === length ? buffer : buffer.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

const dropPartialTrailingChar = (text: string): string => (text.endsWith("\uFFFD") ? text.slice(0, -1) : text);

/** The first `maxBytes` bytes of a file, for programmatic callers that want more than the model-facing view. */
export function readHead(file: string, maxBytes: number): { text: string; truncated: boolean } {
  const { size } = statSync(file);
  const length = Math.min(size, maxBytes);
  return { text: dropPartialTrailingChar(readRange(file, 0, length).toString("utf8")), truncated: size > length };
}
const dropPartialLeadingChar = (text: string): string => (text.startsWith("\uFFFD") ? text.slice(1) : text);

/**
 * The model-facing view of a command's output file. Outputs that fit the character budget are
 * read whole, so the marker counts real lines; larger ones are windowed on disk, so memory
 * stays bounded while the start and the end of the output survive.
 *
 * `limit / 3` characters of head and `2/3` of tail correspond to the same number of bytes only
 * for ASCII, so the whole-file threshold is four bytes per character: every output that could
 * exceed the budget in characters is windowed instead.
 */
export function shapeOutput(file: string, limit: number, fullPath?: string): Truncation {
  const { size } = statSync(file);
  if (size <= limit * 4) {
    return truncateMiddle(collapseCarriageReturns(readFileSync(file, "utf8")), limit, fullPath);
  }

  const headBytes = Math.max(1, Math.floor(limit / 3));
  const tailBytes = Math.max(1, limit - headBytes);
  const headBuffer = readRange(file, 0, headBytes);
  const tailBuffer = readRange(file, size - tailBytes, tailBytes);

  const headNewline = headBuffer.lastIndexOf(10);
  const head = collapseCarriageReturns(
    dropPartialTrailingChar((headNewline > 0 ? headBuffer.subarray(0, headNewline) : headBuffer).toString("utf8")),
  );
  const tailOffset = tailBuffer.indexOf(10);
  const atLineStart = tailOffset === -1 || tailOffset === tailBuffer.length - 1;
  const tail = collapseCarriageReturns(
    dropPartialLeadingChar((atLineStart ? tailBuffer : tailBuffer.subarray(tailOffset + 1)).toString("utf8")),
  );

  const totalLines = countFileLines(file);
  const firstOmitted = Math.min(totalLines, countLines(head) + 1);
  const tailFirstLine = totalLines - countLines(tail) + 1;
  const shownBytes = headBuffer.length + tailBuffer.length;
  const note = marker({
    omitted: Math.max(0, size - shownBytes),
    unit: "bytes",
    firstOmitted,
    lastOmitted: Math.min(totalLines, Math.max(firstOmitted, tailFirstLine - 1)),
    totalLines,
    fullPath,
  });

  return {
    text: head + (head.endsWith("\n") || head === "" ? "" : "\n") + note + tail,
    truncated: true,
  };
}
