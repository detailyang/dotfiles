import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { layoutFooter, type FooterInfo } from "../extensions/footer/layout.ts";

const plain = (_role: string, text: string) => text;
const full: FooterInfo = {
  cwd: "~/art/github/dotfiles",
  branch: "feat/responsive-footer",
  ahead: 2,
  behind: 1,
  model: "group/opus-20251101",
  thinking: "xhigh",
  context: { tokens: 150_000, window: 356_000 },
  cost: 0.1234,
  statuses: ["Advisor · waiting", "🌐 auto"],
};
const render = (width: number, info: FooterInfo = full) => layoutFooter(info, width, plain);

test("desktop width shows every field on one line", () => {
  const lines = render(160);
  assert.equal(lines.length, 1);
  for (const text of ["~/art/github/dotfiles", "feat/responsive-footer ↑2↓1", "group/opus-20251101 xhigh", "42%/356k", "$0.123", "Advisor · waiting", "🌐 auto"]) {
    assert.ok(lines[0].includes(text), `${text} missing from ${lines[0]}`);
  }
  assert.equal(visibleWidth(lines[0]), 160);
});

test("phone width keeps location, model, and context, and moves statuses below", () => {
  const lines = render(44);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /dotfiles/);
  assert.match(lines[0], /\bopus\b/);
  assert.match(lines[0], /42%/);
  assert.doesNotMatch(lines[0], /group\/|20251101|\$|\/356k|Advisor/);
  assert.match(lines[1], /^Advisor · waiting {2}🌐 auto$/);
});

test("fields drop in priority order as the terminal narrows", () => {
  const firstWidth = (needle: string) => {
    for (let width = 20; width <= 200; width++) if (render(width)[0].includes(needle)) return width;
    return Infinity;
  };
  const order = ["42%", "opus", "feat/", "↑2↓1", "xhigh", "/356k", "group/opus-20251101", "$0.123", "Advisor"].map(firstWidth);
  assert.deepEqual([...order].sort((a, b) => a - b), order, `appearance widths: ${order.join(", ")}`);
  assert.ok(order.every(Number.isFinite));
});

test("the path shortens from the left before it disappears", () => {
  const info = { ...full, cwd: "~/art/github/dotfiles/home/.pi/pi-ybw", statuses: [] };
  const widths = [60, 70, 80, 90].map((width) => render(width, info)[0]);
  assert.ok(widths.some((line) => /^…\/\S*pi-ybw /.test(line)), widths.join("\n"));
  assert.ok(render(120, info)[0].includes("~/art/github/dotfiles/home/.pi/pi-ybw"));
});

test("optional fields never shorten a path that already fits", () => {
  for (let width = 80; width <= 200; width++) {
    const [line] = render(width);
    if (/Advisor|\$0\.123|20251101|\/356k/.test(line)) assert.match(line, /^~\/art\/github\/dotfiles /, `width ${width}: ${line}`);
  }
});

test("truncated fields keep their color through the ellipsis", () => {
  const calls: Array<[string, string]> = [];
  layoutFooter(full, 40, (role, text) => { calls.push([role, text]); return text; });
  assert.deepEqual(calls.find(([role]) => role === "branch"), ["branch", "feat/responsi…"]);
});

test("a deep directory does not hide every optional field on a desktop terminal", () => {
  const cwd = "~/" + Array.from({ length: 12 }, (_, i) => `directory-${i}`).join("/");
  const [line] = render(160, { ...full, cwd, statuses: [] });
  assert.match(line, /^…\/\S+directory-11 .*\$0\.123$/);
});

test("no line exceeds the terminal width, including wide characters", () => {
  const info = { ...full, statuses: ["翻訳 中", "🧠 Karpathy", "x".repeat(300)], branch: "b".repeat(80) };
  for (let width = 0; width <= 200; width++) {
    for (const line of layoutFooter(info, width, plain)) {
      assert.ok(visibleWidth(line) <= width, `width ${width}: ${JSON.stringify(line)}`);
    }
  }
});

test("context stays visible on very narrow terminals", () => {
  for (let width = 8; width <= 30; width++) assert.match(render(width)[0], /42%/, `width ${width}`);
});

test("missing data is omitted, and unknown context tokens are not shown as zero", () => {
  assert.deepEqual(render(80, { cwd: "~", context: { tokens: null, window: 200_000 } }), [`~${" ".repeat(73)}?/200k`]);
  assert.deepEqual(render(80, { cwd: "~", statuses: [] }), ["~"]);
});

test("context severity follows Pi's default thresholds", () => {
  const roles: string[] = [];
  const tracking = (role: string, text: string) => { if (text.includes("%")) roles.push(role); return text; };
  for (const tokens of [70_000, 70_001, 90_001]) {
    layoutFooter({ cwd: "~", context: { tokens, window: 100_000 } }, 80, tracking);
  }
  assert.deepEqual(roles, ["context", "warning", "error"]);
});
