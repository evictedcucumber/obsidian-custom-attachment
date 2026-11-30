import { describe, expect, it } from "vitest";
import {
  cleanHeadingText,
  findHeadingAbove,
  getAttachmentFolder,
  sanitizeFileName,
} from "../src/paths";

describe("getAttachmentFolder", () => {
  it("mirrors the note's path under the root", () => {
    expect(getAttachmentFolder("Attachments", "02 - Learn/Azure/Log Storage.md")).toBe(
      "Attachments/02 - Learn/Azure/Log Storage",
    );
  });
  it("handles root-level notes, dotted names and an empty root", () => {
    expect(getAttachmentFolder("Attachments", "Note.md")).toBe("Attachments/Note");
    expect(getAttachmentFolder("Attachments", "v1.2 notes.md")).toBe("Attachments/v1.2 notes");
    expect(getAttachmentFolder("", "A/Note.md")).toBe("A/Note");
  });
  it("keeps other extensions, so a canvas doesn't share a same-named note's folder", () => {
    expect(getAttachmentFolder("Attachments", "A/Plan.canvas")).toBe("Attachments/A/Plan.canvas");
  });
});

describe("sanitizeFileName", () => {
  it("replaces characters that are unsafe in file names or links", () => {
    expect(sanitizeFileName('a/b:c#d^e[f]g|h*i\\j<k>l?m"n')).toBe("a-b-c-d-e-f-g-h-i-j-k-l-m-n");
  });
  it("trims what Windows rejects or looks untidy at the ends", () => {
    expect(sanitizeFileName("What is IoT?")).toBe("What is IoT");
    expect(sanitizeFileName("Internet of Things (IoT)")).toBe("Internet of Things -IoT");
    expect(sanitizeFileName("  Ends with dot. ")).toBe("Ends with dot");
  });
  it("prefixes names Windows reserves for devices", () => {
    expect(sanitizeFileName("CON")).toBe("_CON");
    expect(sanitizeFileName("com1.v2")).toBe("_com1.v2");
    expect(sanitizeFileName("Console")).toBe("Console");
  });
  it("returns an empty string when nothing is left", () => {
    expect(sanitizeFileName("???")).toBe("");
  });
  it("limits the length without leaving a trailing separator", () => {
    expect(sanitizeFileName("x".repeat(99) + " y".repeat(50))).toHaveLength(99);
  });
  it("counts characters, so an emoji at the limit is not split", () => {
    expect(sanitizeFileName("x".repeat(99) + "😀😀")).toBe("x".repeat(99) + "😀");
  });
});

describe("cleanHeadingText", () => {
  it.each([
    ["**Bold** and *em*", "Bold and em"],
    ["`code` ~~gone~~ ==mark==", "code gone mark"],
    ["[[Page|Shown]] and [[Other]]", "Shown and Other"],
    ["[Text](https://example.com/a)", "Text"],
    ["Closed ##", "Closed"],
    ["Has block ^abc-1", "Has block"],
    ["_under_ __score__ snake_case_name", "under score snake_case_name"],
  ])("%s", (raw, expected) => {
    expect(cleanHeadingText(raw)).toBe(expected);
  });
});

describe("findHeadingAbove", () => {
  it("picks the nearest heading of any level at or above the cursor", () => {
    const lines = ["# One", "text", "### Three", "text", "# Later"];
    expect(findHeadingAbove(lines, 1)).toBe("One");
    expect(findHeadingAbove(lines, 2)).toBe("Three");
    expect(findHeadingAbove(lines, 3)).toBe("Three");
  });
  it("returns null above the first heading", () => {
    expect(findHeadingAbove(["text", "# One"], 0)).toBeNull();
  });
  it("ignores frontmatter", () => {
    expect(findHeadingAbove(["---", "# not: heading", "---", "text"], 3)).toBeNull();
  });
  it("ignores code fences, including nested fence markers", () => {
    const lines = ["# Real", "````", "```", "# comment", "```", "````", "text"];
    expect(findHeadingAbove(lines, 6)).toBe("Real");
    expect(findHeadingAbove(["```bash", "# comment", "text"], 2)).toBeNull();
  });
  it("requires a space after the hashes, so tags are not headings", () => {
    expect(findHeadingAbove(["#tag", "#"], 1)).toBeNull();
  });
  it("supports setext headings but not thematic breaks", () => {
    expect(findHeadingAbove(["Title", "=====", "text"], 2)).toBe("Title");
    expect(findHeadingAbove(["Title", "---"], 0)).toBe("Title");
    expect(findHeadingAbove(["", "---", "text"], 2)).toBeNull();
    expect(findHeadingAbove(["- item", "---", "text"], 2)).toBeNull();
    expect(findHeadingAbove(["***", "---", "text"], 2)).toBeNull();
  });
  it("accepts setext titles that start like markers without being one", () => {
    expect(findHeadingAbove(["**Bold title**", "===", "text"], 2)).toBe("Bold title");
    expect(findHeadingAbove(["-5 degrees", "---", "text"], 2)).toBe("-5 degrees");
    expect(findHeadingAbove(["#tag", "===", "text"], 2)).toBe("#tag");
  });
  it("counts the cursor on a setext heading's underline as inside it", () => {
    expect(findHeadingAbove(["# One", "Two", "---"], 2)).toBe("Two");
  });
  it("joins the lines of a multi-line setext heading", () => {
    expect(findHeadingAbove(["text", "", "First", "second", "===", "body"], 5)).toBe(
      "First second",
    );
  });
  it("does not treat a backtick line with backticks after it as a fence", () => {
    expect(findHeadingAbove(["```js``` is inline", "# After", "text"], 2)).toBe("After");
    expect(findHeadingAbove(["~~~ a`b", "# Inside", "text"], 2)).toBeNull();
  });
});
