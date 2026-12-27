import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const src = resolve(import.meta.dirname, "../src");
const sheets = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((path) =>
  path.endsWith(".css"),
);

describe("stylesheets", () => {
  // The production build rewrites light-dark() into variables that only exist next to a literal
  // `color-scheme`, which Mantine sets elsewhere: the color works in development and is empty in
  // the installed app. Use [data-mantine-color-scheme] selectors instead.
  it("do not use light-dark()", () => {
    expect(sheets.length).toBeGreaterThan(10);
    const offenders = sheets.filter((path) =>
      readFileSync(resolve(src, path), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .includes("light-dark("),
    );
    expect(offenders).toEqual([]);
  });
});
