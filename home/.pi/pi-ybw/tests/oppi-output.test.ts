import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  collapseCarriageReturns,
  countFileLines,
  countLines,
  shapeOutput,
  truncateMiddle,
} from "../extensions/oppi/output.ts";

test("countLines counts what a terminal shows", () => {
  assert.equal(countLines(""), 0);
  assert.equal(countLines("one"), 1);
  assert.equal(countLines("one\n"), 1);
  assert.equal(countLines("one\ntwo\n"), 2);
  assert.equal(countLines("one\ntwo"), 2);
});

test("collapseCarriageReturns keeps the last frame of every line", () => {
  assert.equal(collapseCarriageReturns("plain\n"), "plain\n");
  assert.equal(collapseCarriageReturns("1%\r2%\r100%\ndone\n"), "100%\ndone\n");
  assert.equal(collapseCarriageReturns("a\r\nb"), "a\nb");
  assert.equal(collapseCarriageReturns("frame\r"), "frame");
});

test("truncateMiddle leaves a short result untouched", () => {
  assert.deepEqual(truncateMiddle("short", 100), { text: "short", truncated: false });
});

test("truncateMiddle keeps the first third and the last two thirds", () => {
  const text = Array.from({ length: 1000 }, (_value, index) => `line ${index + 1}`).join("\n");
  const result = truncateMiddle(text, 400);

  assert.equal(result.truncated, true);
  assert.ok(result.text.startsWith("line 1\n"), result.text.slice(0, 40));
  assert.ok(result.text.endsWith("line 1000"), result.text.slice(-40));
  assert.match(result.text, /\[... \d+ chars omitted \(lines \d+-\d+ of 1000\)\. \..\.\]/);

  const marker = result.text.indexOf("[...");
  assert.ok(marker > 100 && marker < 200, `marker at ${marker}`);

  for (const line of result.text.split("\n")) {
    assert.ok(line === "" || /^line \d+$/.test(line) || /^\[\.\.\./.test(line), line);
  }
});

test("truncateMiddle names the saved full output", () => {
  const text = "x".repeat(5_000);
  const result = truncateMiddle(text, 300, "/tmp/oppi-output/run-1.full.log");

  assert.equal(result.truncated, true);
  assert.match(result.text, /Full output \(1 lines\): \/tmp\/oppi-output\/run-1\.full\.log/);
  assert.match(result.text, /grep -n PATTERN/);
  assert.match(result.text, /sed -n 'START,ENDp'/);
});

test("truncateMiddle cuts inside one very long line instead of dropping it", () => {
  const text = `${"a".repeat(10_000)}END`;
  const result = truncateMiddle(text, 300);

  assert.equal(result.truncated, true);
  assert.ok(result.text.startsWith("a"));
  assert.ok(result.text.endsWith("END"));
  assert.ok(result.text.length < 600);
});

test("countFileLines counts a file without reading it whole", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oppi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "lines.log");
  writeFileSync(file, "");

  assert.equal(countFileLines(file), 0);
  writeFileSync(file, "one\ntwo\n");
  assert.equal(countFileLines(file), 2);
  writeFileSync(file, "one\ntwo");
  assert.equal(countFileLines(file), 2);
});

test("shapeOutput returns a small file whole", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oppi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "small.log");
  writeFileSync(file, "one\ntwo\n");

  assert.deepEqual(shapeOutput(file, 1_000), { text: "one\ntwo\n", truncated: false });
});

test("shapeOutput truncates in memory with exact line numbers", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oppi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "medium.log");
  writeFileSync(file, Array.from({ length: 200 }, (_value, index) => `row ${index + 1}`).join("\n"));

  const shaped = shapeOutput(file, 400, "/tmp/run.full.log");

  assert.equal(shaped.truncated, true);
  assert.ok(shaped.text.startsWith("row 1\n"));
  assert.ok(shaped.text.endsWith("row 200"));
  assert.match(shaped.text, /\[... \d+ chars omitted \(lines \d+-\d+ of 200\)\. Full output \(200 lines\)/);
});

test("shapeOutput keeps the line range sane for a single very long line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oppi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "one-line.log");
  writeFileSync(file, `${"x".repeat(5_000)}\n`);

  const shaped = shapeOutput(file, 100, "/tmp/run.full.log");

  assert.equal(shaped.truncated, true);
  assert.match(shaped.text, /\(lines 1-1 of 1\)/);
});

test("shapeOutput windows a large file and counts every line", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "oppi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "large.log");
  const rows = Array.from({ length: 5_000 }, (_value, index) => `row ${index + 1}`);
  writeFileSync(file, `${rows.join("\n")}\n`);

  const shaped = shapeOutput(file, 1_000, "/tmp/run.full.log");

  assert.equal(shaped.truncated, true);
  assert.ok(shaped.text.startsWith("row 1\n"));
  assert.ok(shaped.text.trimEnd().endsWith("row 5000"));
  assert.match(shaped.text, /\[... \d+ bytes omitted \(lines \d+-\d+ of 5000\)\. Full output \(5000 lines\)/);
  assert.ok(!shaped.text.includes("\uFFFD"));
  for (const line of shaped.text.split("\n")) {
    assert.ok(line === "" || /^row \d+$/.test(line) || /^\[\.\.\./.test(line), line);
  }
});
