import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { layoutFooter, type FooterInfo } from "../extensions/footer/layout.ts";

const plain = (_role: string, text: string) => text;
const full: FooterInfo = {
  dir: "dotfiles",
  branch: "feat/responsive-footer",
  model: "group/opus-20251101",
  thinking: "xhigh",
  context: { tokens: 150_000, window: 356_000 },
  cacheHit: 87.4,
  statuses: ["Advisor · waiting", "🌐 auto"],
};
const render = (width: number, info: FooterInfo = full) => layoutFooter(info, width, plain);

test("desktop width shows every field on one line, plus statuses below", () => {
  const lines = render(160);
  assert.equal(lines.length, 2);
  for (const text of [
    "dotfiles (feat/responsive-footer)", "group/opus-20251101 xhigh",
    "42%/356k", "87%",
  ]) {
    assert.ok(lines[0].includes(text), `${text} missing from ${lines[0]}`);
  }
  assert.equal(lines[1], "Advisor · waiting  🌐 auto");
  assert.doesNotMatch(lines[0], /art\/github|\$0\.|↑|↓|Advisor/);
  assert.equal(visibleWidth(lines[0]), 160);
});

test("an icon shares the first line instead of adding a status line", () => {
  const lines = layoutFooter({ ...full, icon: "●" }, 160, plain);
  assert.equal(lines.length, 2, "only the existing status line follows");
  assert.match(lines[0]!, /^● dotfiles \(feat\/responsive-footer\)/);
  assert.equal(visibleWidth(lines[0]!), 160);
  for (const width of [24, 44, 80]) {
    const body = layoutFooter({ ...full, icon: "●", statuses: [] }, width, plain);
    assert.equal(body.length, 1, `the icon adds no line at width ${width}`);
    assert.match(body[0]!, /^● /, `the icon stays first at width ${width}`);
  }
});

test("the footer height depends on statuses, never on width", () => {
  for (let width = 10; width <= 200; width++) {
    assert.equal(render(width).length, 2, `statuses at width ${width}`);
    assert.equal(render(width, { ...full, statuses: [] }).length, 1, `no statuses at width ${width}`);
  }
});

test("phone width keeps location, model, and context, and moves statuses below", () => {
  const lines = render(44);
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.match(lines[0], /^dotfiles/);
  assert.match(lines[0], /\bopus\b/);
  assert.match(lines[0], /42%/);
  assert.doesNotMatch(lines[0], /group\/|20251101|\/356k|命中率|Advisor/);
  assert.match(lines[1], /^Advisor · waiting {2}🌐 auto$/);
});

test("fields drop in priority order as the terminal narrows", () => {
  const firstWidth = (needle: string) => {
    for (let width = 20; width <= 220; width++) if (render(width)[0].includes(needle)) return width;
    return Infinity;
  };
  const order = [
    "42%", "opus", "feat/", "xhigh", "/356k",
    "responsive-footer", "20251101", "87%",
  ].map(firstWidth);
  assert.deepEqual([...order].sort((a, b) => a - b), order, `appearance widths: ${order.join(", ")}`);
  assert.ok(order.every(Number.isFinite));
});

test("usage fields stay text-only and color the hit rate by health", () => {
  const roles: Array<[string, string]> = [];
  const [line] = layoutFooter({ ...full, cacheHit: 100 }, 160, (role, text) => { roles.push([role, text]); return text; });
  assert.match(line, /42%\/356k · 100%$/);
  assert.doesNotMatch(line, /[▰▱]|命中率/);
  assert.deepEqual(roles.find(([, text]) => text === "100%"), ["success", "100%"]);
  roles.length = 0;
  layoutFooter({ ...full, cacheHit: 40 }, 160, (role, text) => { roles.push([role, text]); return text; });
  assert.deepEqual(roles.find(([, text]) => text === "40%"), ["muted", "40%"]);
});

test("a long directory name is clipped instead of hiding other fields", () => {
  const dir = "a".repeat(50);
  assert.ok(render(160, { ...full, dir, statuses: [] })[0].includes(`${dir} `));
  const narrow = render(80, { ...full, dir, statuses: [] })[0];
  assert.match(narrow, /^a+… \(feat\/responsive-footer\) /);
  assert.doesNotMatch(narrow, /a{30}/);
});

test("the branch sits in parentheses after the directory", () => {
  const calls: Array<[string, string]> = [];
  layoutFooter(full, 160, (role, text) => { calls.push([role, text]); return text; });
  assert.deepEqual(calls.slice(0, 4), [["dir", "dotfiles"], ["separator", "("], ["branch", "feat/responsive-footer"], ["separator", ")"]]);
  assert.ok(calls.some(([role, text]) => role === "separator" && text === ")"));
});

test("the path is never shown", () => {
  const calls: string[] = [];
  layoutFooter(full, 160, (_role, text) => { calls.push(text); return text; });
  assert.ok(calls.includes("dotfiles"));
  assert.ok(calls.every((text) => !text.includes("/art") && !text.startsWith("~")));
});

test("truncated fields keep their color through the ellipsis", () => {
  const calls: Array<[string, string]> = [];
  layoutFooter(full, 50, (role, text) => { calls.push([role, text]); return text; });
  assert.deepEqual(calls.find(([role]) => role === "branch"), ["branch", "feat/responsi…"]);
});

test("no line exceeds the terminal width, including wide characters", () => {
  const info = { ...full, dir: "x".repeat(200), statuses: ["翻訳 中", "🧠 Karpathy", "x".repeat(300)], branch: "b".repeat(80) };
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
  assert.match(render(80, { dir: "~", context: { tokens: null, window: 200_000 } })[0], /^~ +\?\/200k$/);
  assert.deepEqual(render(80, { dir: "~", statuses: [] }), ["~"]);
});

test("context severity follows Pi's default thresholds", () => {
  const roles: string[] = [];
  const tracking = (role: string, text: string) => { if (text.includes("%")) roles.push(role); return text; };
  for (const tokens of [70_000, 70_001, 90_001]) {
    layoutFooter({ dir: "~", context: { tokens, window: 100_000 } }, 80, tracking);
  }
  assert.deepEqual(roles, ["success", "warning", "error"]);
});
