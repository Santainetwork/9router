import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..", "..");

const sidebar = readFileSync(join(root, "src/shared/components/Sidebar.js"), "utf8");
const layout = readFileSync(join(root, "src/shared/components/layouts/DashboardLayout.js"), "utf8");

test("sidebar renders exactly one desktop width class", () => {
  const aside = sidebar.match(/<aside[^>]*className=\{([\s\S]*?)\}>/);
  assert.ok(aside, "sidebar aside element must exist");
  const cls = aside[1];
  // Expanded uses the glass shell's w-72; compact overrides it with lg:w-16.
  // Emitting both sticky widths would let CSS source order decide instead.
  assert.match(cls, /compact && "lg:w-16"/, "compact must override the expanded w-72 width");
  assert.doesNotMatch(cls, /lg:w-64/, "expanded width comes from w-72, not a stacked lg:w-64");
});

test("compact sidebar uses a narrow centered icon rail", () => {
  assert.match(sidebar, /compact && "lg:w-16"/);
  assert.match(sidebar, /compact && "lg:justify-center lg:gap-0 lg:px-0"/);
  assert.match(sidebar, /compact && "lg:hidden"/);
  assert.match(sidebar, /compact && "lg:sr-only"/);
});

test("dashboard content uses compact responsive padding", () => {
  assert.match(layout, /"px-3 py-4 sm:p-5 lg:p-6"/);
  assert.doesNotMatch(layout, /lg:p-10/);
});
