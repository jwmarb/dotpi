import { describe, expect, test } from "vitest";
import { applySlashCompletion, slashCompletion, type CompletionItem } from "./completion";

const fakeCommand: CompletionItem = {
  kind: "command",
  name: "fake",
  description: "Fake command",
  insertText: "/fake ",
};
const fakeOther: CompletionItem = {
  kind: "command",
  name: "other",
  description: "Other fake command",
  parameterHint: "[arg]",
  insertText: "/other ",
};
const fakeSkill: CompletionItem = {
  kind: "skill",
  name: "fakeskill",
  description: "Fake skill",
  insertText: "/skill:fakeskill ",
};
const items = [fakeCommand, fakeOther, fakeSkill];

describe("slashCompletion", () => {
  test("/f returns only the fake matching item with activeIndex 0", () => {
    expect(slashCompletion("/f", items)).toEqual({ items: [fakeCommand], activeIndex: 0 });
  });

  test("/ returns fake items in input order", () => {
    expect(slashCompletion("/", items)).toEqual({ items, activeIndex: 0 });
  });

  test("matches against insertText, including the /skill: form", () => {
    expect(slashCompletion("/skill:", items)).toEqual({ items: [fakeSkill], activeIndex: 0 });
    expect(slashCompletion("/skill:f", items)).toEqual({ items: [fakeSkill], activeIndex: 0 });
  });

  test("plain text and no matches return undefined", () => {
    expect(slashCompletion("hello", items)).toBeUndefined();
    expect(slashCompletion("", items)).toBeUndefined();
    expect(slashCompletion("/zzz", items)).toBeUndefined();
    expect(slashCompletion("before /zzz", items)).toBeUndefined();
    expect(slashCompletion("/fake ", items)).toBeUndefined();
  });

  test("only the trailing slash token is matched", () => {
    expect(slashCompletion("before /f", items)).toEqual({ items: [fakeCommand], activeIndex: 0 });
    expect(slashCompletion("before hello", items)).toBeUndefined();
  });
});

describe("applySlashCompletion", () => {
  test("returns the item's literal insertText", () => {
    expect(applySlashCompletion("/f", fakeCommand)).toBe("/fake ");
    expect(applySlashCompletion("/skill:f", fakeSkill)).toBe("/skill:fakeskill ");
  });

  test("preserves preceding draft text and replaces only the trailing token", () => {
    expect(applySlashCompletion("before /f", fakeCommand)).toBe("before /fake ");
    expect(applySlashCompletion("before /skill:", fakeSkill)).toBe("before /skill:fakeskill ");
  });

  test("leaves text without a trailing slash token unchanged", () => {
    expect(applySlashCompletion("hello", fakeCommand)).toBe("hello");
  });
});
