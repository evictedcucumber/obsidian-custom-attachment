const MAX_NAME_BYTES = 200;
const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|conin\$|conout\$|com[\d¹²³]|lpt[\d¹²³]) *(\.|$)/i;
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const ATX_HEADING = /^ {0,3}#{1,6}[ \t]+(.+)$/;
const SETEXT_UNDERLINE = /^ {0,3}(=+|-+)[ \t]*$/;
const NOT_SETEXT_TITLE =
  /^(?:[ \t]*$| {0,3}(?:[>|]|[-*+](?:[ \t]|$)|#{1,6}(?:[ \t]|$)|\d+[.)](?:[ \t]|$)|(?:[-*_][ \t]*){3,}$))/;

/**
 * The folder for a note's attachments: `<root>/<note folder>/<note name>`. Only `.md` is dropped,
 * so `Plan.md` and `Plan.canvas` get separate folders.
 */
export function getAttachmentFolder(root: string, notePath: string): string {
  return [root, notePath.replace(/\.md$/i, "")]
    .join("/")
    .split("/")
    .filter(Boolean)
    .join("/");
}

export function isInsideFolder(path: string, folder: string): boolean {
  const lowerPath = path.toLowerCase();
  const lowerFolder = folder.toLowerCase();
  return lowerFolder !== "" && (lowerPath === lowerFolder || lowerPath.startsWith(`${lowerFolder}/`));
}

/** Cuts text to at most `maxBytes` of UTF-8 without splitting a code point. */
function truncateUtf8(text: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  let bytes = 0;
  let result = "";
  for (const char of text) {
    bytes += encoder.encode(char).length;
    if (bytes > maxBytes) break;
    result += char;
  }
  return result;
}

/**
 * Makes text safe to use as a file name, or returns "" if nothing usable is left. Unsafe characters
 * become "-" (parentheses are dropped), repeated hyphens collapse, and leading and trailing hyphens,
 * dots and whitespace are trimmed.
 */
export function sanitizeFileName(name: string): string {
  const trimEnds = (text: string) => text.replace(/^[-\s.]+|[-\s.]+$/g, "");
  const replaced = name
    .replace(/[\t\n\v\f\r]/g, " ")
    .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[()]/g, "")
    .replace(/[#^[\]|*\\<>:?/"]/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/\s+/g, " ");
  const safe = trimEnds(truncateUtf8(trimEnds(replaced), MAX_NAME_BYTES));
  return WINDOWS_RESERVED_NAME.test(safe) ? `_${safe}` : safe;
}

/** Reduces raw heading markdown to the text a reader sees. */
export function cleanHeadingText(raw: string): string {
  return raw
    .replace(/[ \t]+#+[ \t]*$/, "")
    .replace(/[ \t]+\^[\w-]+[ \t]*$/, "")
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2")
    .replace(/\[\[([^\]]*)\]\]/g, "$1")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|\*|~~|==|`/g, "")
    .replace(/(^|\W)(_{1,2})(.+?)\2(?=\W|$)/g, "$1$3")
    .trim();
}

/** Finds the nearest heading at or above `cursorLine`, ignoring frontmatter and code blocks. */
export function findHeadingAbove(lines: string[], cursorLine: number): string | null {
  let heading: string | null = null;
  let fence: string | null = null;
  let paragraph: string[] = [];
  let start = 0;

  if (lines[0]?.trimEnd() === "---") {
    const end = lines.findIndex((line, i) => i > 0 && /^(---|\.\.\.)\s*$/.test(line));
    if (end !== -1) start = end + 1;
  }

  for (let i = start; i <= cursorLine && i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fenceMatch = FENCE.exec(line);

    if (fence !== null) {
      const closes =
        fenceMatch?.[1]?.[0] === fence[0] &&
        (fenceMatch?.[1]?.length ?? 0) >= fence.length &&
        fenceMatch?.[2]?.trim() === "";
      if (closes) fence = null;
      continue;
    }
    // A backtick fence's info string can't contain backticks.
    if (fenceMatch?.[1] && !(fenceMatch[1].startsWith("`") && fenceMatch[2]?.includes("`"))) {
      fence = fenceMatch[1];
      paragraph = [];
      continue;
    }

    const atx = ATX_HEADING.exec(line)?.[1];
    if (atx !== undefined) {
      heading = cleanHeadingText(atx) || heading;
      paragraph = [];
    } else if (NOT_SETEXT_TITLE.test(line)) {
      paragraph = [];
    } else {
      paragraph.push(line.trim());
      if (SETEXT_UNDERLINE.test(lines[i + 1] ?? "")) {
        heading = cleanHeadingText(paragraph.join(" ")) || heading;
        paragraph = [];
        i++;
      }
    }
  }
  return heading;
}
