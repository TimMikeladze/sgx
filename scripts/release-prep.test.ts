import { expect, test } from "bun:test";
import { checkChangelog, stampChangelog } from "./release-prep.ts";

test("stamps the Unreleased section with the version", () => {
  expect(stampChangelog("# Changelog\n\n## Unreleased\n\n- a\n\n## 0.1.0\n", "0.2.0"))
    .toBe("# Changelog\n\n## 0.2.0\n\n- a\n\n## 0.1.0\n");
});

test("leaves a changelog that already has the version", () => {
  const text = "## 0.2.0\n\n- a\n";
  expect(stampChangelog(text, "0.2.0")).toBe(text);
});

test("refuses a release with nothing written for it", () => {
  expect(() => stampChangelog("## 0.1.0\n\n- a\n", "0.2.0")).toThrow("Unreleased");
});

test("check passes with an Unreleased section or a section written ahead", () => {
  expect(() => checkChangelog("## Unreleased\n\n- a\n\n## 0.1.0\n", "0.1.0")).not.toThrow();
  expect(() => checkChangelog("## 0.2.0\n\n- a\n\n## 0.1.0\n", "0.1.0")).not.toThrow();
});

test("check fails when the newest section is the current version", () => {
  expect(() => checkChangelog("# Changelog\n\n## 0.1.0\n\n- a\n", "0.1.0")).toThrow("Unreleased");
});
