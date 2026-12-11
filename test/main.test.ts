import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App, MarkdownView, TAbstractFile, TFile, TFolder, Vault } from "obsidian";
import { convertToJpeg } from "../src/jpeg";
import HeadingAttachmentsPlugin from "../src/main";
import { notices } from "./obsidian-stub";

vi.mock("../src/jpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/jpeg")>()),
  convertToJpeg: vi.fn(),
}));

const ROOT = "99 - Meta/01 - Attachments";
const SETTLE_MS = 2000;

// The stub's constructors take a path, or nothing, unlike the real typings.
const newFile = (path: string) => new (TFile as unknown as new (path: string) => TFile)(path);
const newFolder = (path: string) => new (TFolder as unknown as new (path: string) => TFolder)(path);
const newMarkdownView = () => new (MarkdownView as unknown as new () => MarkdownView)();

class FakeApp {
  files = new Map<string, TAbstractFile>();
  contents = new Map<string, string>();
  hiddenFiles = new Map<string, string[]>();
  unindexed = new Set<string>();
  resolvedListeners = new Set<() => void>();
  renameListener: (file: TAbstractFile, oldPath: string) => void = () => {};
  deleteListener: (file: TAbstractFile) => void = () => {};
  layoutCallbacks: (() => void)[] = [];
  layoutReady = true;
  activeEditor: unknown = null;
  activeFile: TFile | null = null;
  saved: string[] = [];
  savedData: ArrayBuffer[] = [];

  vault = {
    on: vi.fn((name: string, listener: (file: TAbstractFile, oldPath: string) => void) => {
      if (name === "rename") this.renameListener = listener;
      if (name === "delete") this.deleteListener = listener as (file: TAbstractFile) => void;
      return {};
    }),
    getAbstractFileByPath: (path: string) => this.files.get(path) ?? null,
    getAbstractFileByPathInsensitive: (path: string) =>
      [...this.files.values()].find((f) => f.path.toLowerCase() === path.toLowerCase()) ?? null,
    getAllLoadedFiles: () => [...this.files.values()],
    getMarkdownFiles: () =>
      [...this.files.values()].filter((f): f is TFile => f instanceof TFile && f.extension === "md"),
    getFiles: () => [...this.files.values()].filter((f): f is TFile => f instanceof TFile),
    cachedRead: vi.fn(async (file: TFile) => this.contents.get(file.path) ?? ""),
    createFolder: vi.fn(async (path: string) => {
      if (this.files.has(path)) throw new Error("Folder already exists.");
      this.addFolder(path);
    }),
    delete: async (file: TAbstractFile) => {
      this.detach(file);
      if (file instanceof TFolder) Vault.recurseChildren(file, (f) => this.files.delete(f.path));
      this.files.delete(file.path);
      this.deleteListener(file);
    },
    adapter: {
      list: vi.fn(async (path: string) => {
        const children = (this.files.get(path) as TFolder | undefined)?.children ?? [];
        return {
          files: [
            ...children.filter((c) => c instanceof TFile).map((c) => c.path),
            ...(this.hiddenFiles.get(path) ?? []).map((name) => `${path}/${name}`),
          ],
          folders: children.filter((c) => c instanceof TFolder).map((c) => c.path),
        };
      }),
    },
    getAvailablePathForAttachments: async (name: string, extension: string, _source: TFile | null) =>
      `core/${name}.${extension}`,
  };
  workspace = {
    getActiveFile: () => this.activeFile,
    get activeEditor() {
      return null as unknown;
    },
    onLayoutReady: (callback: () => void) => {
      if (this.layoutReady) callback();
      else this.layoutCallbacks.push(callback);
    },
  };
  metadataCache = {
    resolvedLinks: {} as Record<string, Record<string, number>>,
    getFileCache: (file: TFile) => (this.unindexed.has(file.path) ? null : {}),
    on: vi.fn((_name: string, listener: () => void) => {
      this.resolvedListeners.add(listener);
      return listener;
    }),
    offref: vi.fn((listener: () => void) => this.resolvedListeners.delete(listener)),
  };
  fileManager = {
    renameFile: vi.fn(async (file: TAbstractFile, path: string) => this.rename(file, path)),
    trashFile: vi.fn(async (file: TAbstractFile) => this.vault.delete(file)),
  };

  constructor() {
    Object.defineProperty(this.workspace, "activeEditor", { get: () => this.activeEditor });
  }

  async saveAttachment(name: string, extension: string, data: ArrayBuffer) {
    this.savedData.push(data);
    const path = await this.vault.getAvailablePathForAttachments(name, extension, this.activeFile);
    this.addFile(path);
    this.saved.push(path);
    return this.files.get(path) as TFile;
  }

  private detach(file: TAbstractFile) {
    const { parent } = file;
    if (parent instanceof TFolder) parent.children = parent.children.filter((c) => c !== file);
  }
  /** Moves a file or folder with its descendants and fires `rename` for it, as Obsidian does. */
  rename(file: TAbstractFile, path: string) {
    const oldPath = file.path;
    const moved: TAbstractFile[] = [];
    if (file instanceof TFolder) Vault.recurseChildren(file, (f) => moved.push(f));
    else moved.push(file);
    this.detach(file);
    for (const f of moved) this.files.delete(f.path);
    for (const f of moved) {
      f.path = path + f.path.slice(oldPath.length);
      this.files.set(f.path, f);
    }
    this.link(file);
    this.renameListener(file, oldPath);
  }
  private link(file: TAbstractFile) {
    const parentPath = file.path.split("/").slice(0, -1).join("/");
    if (!parentPath) return;
    const parent = this.addFolder(parentPath);
    file.parent = parent;
    parent.children.push(file);
  }
  addFolder(path: string): TFolder {
    const existing = this.files.get(path);
    if (existing instanceof TFolder) return existing;
    const folder = newFolder(path);
    this.files.set(path, folder);
    this.link(folder);
    return folder;
  }
  addFile(path: string, content = ""): TFile {
    const file = newFile(path);
    this.files.set(path, file);
    this.contents.set(path, content);
    this.link(file);
    return file;
  }
  addHiddenFile(folder: string, name: string) {
    this.hiddenFiles.set(folder, [...(this.hiddenFiles.get(folder) ?? []), name]);
  }
  openNote(path: string, content: string, cursorLine: number) {
    const file = (this.files.get(path) as TFile | undefined) ?? this.addFile(path);
    this.activeFile = file;
    const editor = { getValue: () => content, getCursor: () => ({ line: cursorLine, ch: 0 }) };
    this.activeEditor = { editor, file };
    return file;
  }
  /** Indexes the given notes and fires `resolved`. */
  resolve(...paths: string[]) {
    for (const path of paths) this.unindexed.delete(path);
    for (const listener of [...this.resolvedListeners]) listener();
  }
  becomeLayoutReady() {
    this.layoutReady = true;
    for (const callback of this.layoutCallbacks) callback();
  }
}

async function setup(options: { data?: unknown; layoutReady?: boolean } = {}) {
  notices.length = 0;
  const fake = new FakeApp();
  fake.layoutReady = options.layoutReady ?? true;
  const originals = {
    saveAttachment: fake.saveAttachment,
    getAvailablePathForAttachments: fake.vault.getAvailablePathForAttachments,
  };
  const plugin = new HeadingAttachmentsPlugin(fake as unknown as App, {} as never);
  plugin.loadData = async () => options.data ?? null;
  await plugin.onload();
  plugin.settings.convertImagesToJpeg = false;
  const paste = (ext = "png") =>
    (fake as unknown as App).saveAttachment("Pasted image 2026", ext, new ArrayBuffer(0));
  return { fake, plugin, paste, originals };
}

type Context = Awaited<ReturnType<typeof setup>>;

describe("saving attachments", () => {
  let ctx: Context;
  beforeEach(async () => {
    ctx = await setup();
  });

  it("uses the note's folder and the heading above the cursor", async () => {
    ctx.fake.openNote("02 - Learn/Azure.md", "# First\ntext\n## Second\nhere", 3);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/02 - Learn/Azure/Second.png`]);
  });

  it("finds the heading in a note with Windows line endings", async () => {
    ctx.fake.openNote("Note.md", "# First\r\ntext\r\n## Second\r\nhere", 3);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Second.png`]);
  });

  it("numbers duplicates under one heading, case-insensitively", async () => {
    ctx.fake.openNote("Note.md", "# Same\ntext", 1);
    ctx.fake.addFile(`${ROOT}/Note/SAME.jpg`);
    await ctx.paste("jpg");
    await ctx.paste("jpg");
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Same-1.jpg`, `${ROOT}/Note/Same-2.jpg`]);
  });

  it("numbers duplicates when Obsidian has no case-insensitive lookup", async () => {
    Reflect.deleteProperty(ctx.fake.vault, "getAbstractFileByPathInsensitive");
    ctx.fake.openNote("Note.md", "# Same\ntext", 1);
    ctx.fake.addFile(`${ROOT}/Note/SAME.jpg`);
    await ctx.paste("jpg");
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Same-1.jpg`]);
  });

  it("gives simultaneous saves under one heading distinct names", async () => {
    ctx.fake.openNote("Note.md", "# Same\ntext", 1);
    await Promise.all([ctx.paste(), ctx.paste(), ctx.paste()]);
    expect(ctx.fake.saved).toEqual([
      `${ROOT}/Note/Same.png`,
      `${ROOT}/Note/Same-1.png`,
      `${ROOT}/Note/Same-2.png`,
    ]);
  });

  it("falls back to the note name when there is no usable heading", async () => {
    ctx.fake.openNote("Note.md", "no heading", 0);
    await ctx.paste();
    ctx.fake.openNote("Other.md", "# ???\ntext", 1);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Note.png`, `${ROOT}/Other/Other.png`]);
  });

  it("falls back to the note name in reading view", async () => {
    const file = ctx.fake.openNote("Note.md", "# Heading", 0);
    const view = Object.assign(newMarkdownView(), {
      editor: (ctx.fake.activeEditor as { editor: unknown }).editor,
      file,
      getMode: () => "preview",
    });
    ctx.fake.activeEditor = view;
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Note.png`]);
  });

  it("leaves saves without a source note to Obsidian", async () => {
    const path = await ctx.fake.vault.getAvailablePathForAttachments("x", "png", null as never);
    expect(path).toBe("core/x.png");
  });

  it("creates the note's folder even when a differently cased one exists", async () => {
    ctx.fake.addFolder(`${ROOT}/Notes`);
    ctx.fake.openNote("notes.md", "# Heading", 0);
    await ctx.paste();
    expect(ctx.fake.files.has(`${ROOT}/notes`)).toBe(true);
    expect(ctx.fake.saved).toEqual([`${ROOT}/notes/Heading.png`]);
  });

  it("carries on when the folder appears while it is being created", async () => {
    ctx.fake.vault.createFolder.mockImplementationOnce(async (path) => {
      ctx.fake.addFolder(path);
      throw new Error("Folder already exists.");
    });
    ctx.fake.openNote("Note.md", "# Heading", 0);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.png`]);
  });

  it("fails the save when the folder can't be created", async () => {
    ctx.fake.vault.createFolder.mockRejectedValueOnce(new Error("denied"));
    ctx.fake.openNote("Note.md", "# Heading", 0);
    await expect(ctx.paste()).rejects.toThrow("denied");
  });

  it("restores Obsidian's methods on unload", async () => {
    ctx.plugin.unload();
    const app = ctx.fake as unknown as App;
    expect(app.saveAttachment).toBe(ctx.originals.saveAttachment);
    expect(app.vault.getAvailablePathForAttachments).toBe(
      ctx.originals.getAvailablePathForAttachments,
    );
    ctx.fake.openNote("Note.md", "# Heading", 0);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual(["core/Pasted image 2026.png"]);
  });

  it("keeps a later plugin's wrappers on unload", async () => {
    const app = ctx.fake as unknown as App;
    const laterSave = async () => newFile("later.png");
    const laterPath = async () => "later.png";
    app.saveAttachment = laterSave;
    app.vault.getAvailablePathForAttachments = laterPath;
    ctx.plugin.unload();
    expect(app.saveAttachment).toBe(laterSave);
    expect(app.vault.getAvailablePathForAttachments).toBe(laterPath);
  });

  it("stops acting once unloaded, even inside a later plugin's wrappers", async () => {
    const app = ctx.fake as unknown as App;
    const ourSave = app.saveAttachment;
    const ourPath = app.vault.getAvailablePathForAttachments;
    app.saveAttachment = (...args) => ourSave(...args);
    app.vault.getAvailablePathForAttachments = (...args) => ourPath(...args);
    ctx.plugin.unload();
    ctx.fake.openNote("Note.md", "# Heading", 0);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual(["core/Pasted image 2026.png"]);
  });
});

describe("renaming notes", () => {
  let ctx: Context;
  beforeEach(async () => {
    ctx = await setup();
  });
  const rename = async (file: TAbstractFile, path: string) => {
    ctx.fake.rename(file, path);
    await ctx.plugin.whenMovesSettled();
  };

  it("moves attachments through renameFile and removes emptied folders", async () => {
    const note = ctx.fake.addFile("A/B/Old.md");
    ctx.fake.addFile(`${ROOT}/A/B/Old/One.png`);
    ctx.fake.addFile(`${ROOT}/A/B/Old/Two.png`);
    await rename(note, "C/New.md");

    expect(ctx.fake.fileManager.renameFile).toHaveBeenCalledTimes(2);
    expect(ctx.fake.files.has(`${ROOT}/C/New/One.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/C/New/Two.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/A`)).toBe(false);
    expect(ctx.fake.files.has(ROOT)).toBe(true);
  });

  it("does not overwrite attachments already in the target folder", async () => {
    const note = ctx.fake.addFile("Old.md");
    ctx.fake.addFile(`${ROOT}/Old/One.png`);
    ctx.fake.addFile(`${ROOT}/New/One.png`);
    await rename(note, "New.md");
    expect(ctx.fake.files.has(`${ROOT}/New/One-1.png`)).toBe(true);
  });

  it("keeps attachment names when only the note's case changes", async () => {
    const note = ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    await rename(note, "note.md");
    expect(ctx.fake.files.has(`${ROOT}/note/Pic.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/note/Pic-1.png`)).toBe(false);
  });

  it("leaves subfolders belonging to a same-named note folder alone", async () => {
    const note = ctx.fake.addFile("Topic.md");
    ctx.fake.addFile(`${ROOT}/Topic/Own.png`);
    ctx.fake.addFile(`${ROOT}/Topic/Child/Theirs.png`);
    await rename(note, "Renamed.md");
    expect(ctx.fake.files.has(`${ROOT}/Renamed/Own.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Topic/Child/Theirs.png`)).toBe(true);
  });

  it("keeps a folder that still holds hidden files", async () => {
    const note = ctx.fake.addFile("Old.md");
    ctx.fake.addFile(`${ROOT}/Old/Pic.png`);
    ctx.fake.addHiddenFile(`${ROOT}/Old`, ".sync-marker");
    await rename(note, "New.md");
    expect(ctx.fake.files.has(`${ROOT}/New/Pic.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Old`)).toBe(true);
  });

  it("moves attachments for every note in a renamed folder, even if child events also fire", async () => {
    const note = ctx.fake.addFile("Old/Sub/Note.md");
    ctx.fake.addFile(`${ROOT}/Old/Sub/Note/Pic.png`);
    ctx.fake.rename(ctx.fake.files.get("Old")!, "New");
    ctx.fake.renameListener(note, "Old/Sub/Note.md");
    await ctx.plugin.whenMovesSettled();

    expect(ctx.fake.files.has(`${ROOT}/New/Sub/Note/Pic.png`)).toBe(true);
    expect(ctx.fake.fileManager.renameFile).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a non-note", "Doc.pdf", "Paper.pdf", `${ROOT}/Doc.pdf/Pic.png`],
    ["a note inside the root", `${ROOT}/Doc/Drawing.md`, `${ROOT}/Doc/Sketch.md`, `${ROOT}/${ROOT}/Doc/Drawing/Pic.png`],
    ["a note moved into the root", "Doc.md", `${ROOT}/Doc.md`, `${ROOT}/Doc/Pic.png`],
    ["a note moved out of the root", `${ROOT}/Doc.md`, "Doc.md", `${ROOT}/${ROOT}/Doc/Pic.png`],
  ])("leaves attachments alone when renaming %s", async (_name, from, to, attachment) => {
    const file = ctx.fake.addFile(from);
    ctx.fake.addFile(attachment);
    await rename(file, to);
    expect(ctx.fake.fileManager.renameFile).not.toHaveBeenCalled();
    expect(ctx.fake.files.has(attachment)).toBe(true);
  });

  it.each([
    ["99 - Meta", "Meta", "Meta/01 - Attachments"],
    [ROOT, "Files", "Files"],
  ])("follows a rename of %s to %s", async (oldPath, newPath, newRoot) => {
    ctx.fake.rename(ctx.fake.addFolder(oldPath), newPath);
    expect(ctx.plugin.settings.attachmentRoot).toBe(newRoot);

    const note = ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${newRoot}/Note/Pic.png`);
    await rename(note, "Renamed.md");
    expect(ctx.fake.files.has(`${newRoot}/Renamed/Pic.png`)).toBe(true);
  });

  it("moves attachments of notes in a renamed folder that holds the root", async () => {
    ctx.fake.addFile("99 - Meta/Note.md");
    ctx.fake.addFile(`${ROOT}/99 - Meta/Note/Pic.png`);
    await rename(ctx.fake.files.get("99 - Meta")!, "Meta");

    expect(ctx.fake.files.has("Meta/01 - Attachments/Meta/Note/Pic.png")).toBe(true);
    expect(ctx.fake.fileManager.renameFile).toHaveBeenCalledTimes(1);
  });

  it("follows a folder rename only when its case matches the root's path", async () => {
    ctx.fake.rename(ctx.fake.addFolder("99 - meta"), "Other");
    expect(ctx.plugin.settings.attachmentRoot).toBe(ROOT);
  });

  it("ignores folder renames outside the root's path", async () => {
    ctx.fake.renameListener(ctx.fake.addFolder("99 - Metadata"), "Other");
    ctx.fake.renameListener(ctx.fake.addFolder("Elsewhere"), "99 - Met");
    expect(ctx.plugin.settings.attachmentRoot).toBe(ROOT);
  });

  it("reports a failed move and keeps handling later renames", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const first = ctx.fake.addFile("One.md");
    ctx.fake.addFile(`${ROOT}/One/Pic.png`);
    ctx.fake.fileManager.renameFile.mockRejectedValueOnce(new Error("locked"));
    await rename(first, "One2.md");
    expect(error).toHaveBeenCalled();
    expect(notices).toEqual([expect.stringContaining("Couldn't move attachments of One2.md")]);

    const second = ctx.fake.addFile("Two.md");
    ctx.fake.addFile(`${ROOT}/Two/Pic.png`);
    await rename(second, "Two2.md");
    expect(ctx.fake.files.has(`${ROOT}/Two2/Pic.png`)).toBe(true);
    error.mockRestore();
  });

  it("reports a failed save of the followed root", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.plugin.saveData = vi.fn().mockRejectedValue(new Error("disk full"));
    ctx.fake.rename(ctx.fake.addFolder(ROOT), "Files");
    await vi.waitFor(() =>
      expect(notices).toEqual([expect.stringContaining("Couldn't save the renamed attachment root")]),
    );
    expect(ctx.plugin.settings.attachmentRoot).toBe("Files");
    error.mockRestore();
  });
});

describe("deleting notes", () => {
  let ctx: Context;
  beforeEach(async () => {
    vi.useFakeTimers();
    ctx = await setup();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const settle = async () => {
    await vi.runAllTimersAsync();
    await ctx.plugin.whenMovesSettled();
  };
  const remove = async (path: string) => {
    await ctx.fake.vault.delete(ctx.fake.files.get(path)!);
    await settle();
  };

  it("trashes attachments no other note links to and removes emptied folders", async () => {
    ctx.fake.addFile("A/Note.md");
    ctx.fake.addFile(`${ROOT}/A/Note/Pic.png`);
    ctx.fake.metadataCache.resolvedLinks = { "A/Note.md": { [`${ROOT}/A/Note/Pic.png`]: 1 } };
    await remove("A/Note.md");
    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(ctx.fake.files.has(`${ROOT}/A`)).toBe(false);
    expect(ctx.fake.files.has(ROOT)).toBe(true);
  });

  it("waits for the delete to settle before trashing anything", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    await ctx.fake.vault.delete(ctx.fake.files.get("Note.md")!);
    await vi.advanceTimersByTimeAsync(SETTLE_MS - 1);
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
    await settle();
    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
  });

  it("keeps attachments another note links to, and subfolders", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Shared.png`);
    ctx.fake.addFile(`${ROOT}/Note/Own.png`);
    ctx.fake.addFile(`${ROOT}/Note/Child/Pic.png`);
    ctx.fake.metadataCache.resolvedLinks = { "Other.md": { [`${ROOT}/Note/Shared.png`]: 1 } };
    await remove("Note.md");
    expect(ctx.fake.files.has(`${ROOT}/Note/Shared.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Note/Own.png`)).toBe(false);
    expect(ctx.fake.files.has(`${ROOT}/Note/Child/Pic.png`)).toBe(true);
  });

  it("does not clean up after a note that was recreated, as git or sync does", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    await ctx.fake.vault.delete(ctx.fake.files.get("Note.md")!);
    ctx.fake.addFile("Note.md");
    await settle();
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
    expect(ctx.fake.files.has(`${ROOT}/Note/Pic.png`)).toBe(true);
  });

  it("keeps attachments that a canvas shows, reading each canvas once", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Shown.png`);
    ctx.fake.addFile(`${ROOT}/Note/Other.png`);
    ctx.fake.addFile(`${ROOT}/Note/Own.png`);
    ctx.fake.addFile(
      "Board.canvas",
      JSON.stringify({
        nodes: [
          { type: "file", file: `${ROOT}/Note/Shown.png` },
          { type: "text", text: "hello", file: `${ROOT}/Note/Own.png` },
          null,
        ],
      }),
    );
    ctx.fake.addFile("Other.canvas", JSON.stringify({ nodes: [{ type: "file", file: `${ROOT}/Note/Other.png` }] }));
    await remove("Note.md");
    expect(ctx.fake.files.has(`${ROOT}/Note/Shown.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Note/Other.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Note/Own.png`)).toBe(false);
    expect(ctx.fake.vault.cachedRead).toHaveBeenCalledTimes(2);
  });

  it.each(["{not json", "null", '"text"', '{"nodes": 5}'])(
    "skips a canvas that holds %s",
    async (content) => {
      ctx.fake.addFile("Note.md");
      ctx.fake.addFile(`${ROOT}/Note/Own.png`);
      ctx.fake.addFile("Odd.canvas", content);
      await remove("Note.md");
      expect(ctx.fake.files.has(`${ROOT}/Note/Own.png`)).toBe(false);
    },
  );

  it("trashes nothing when a canvas can't be read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Own.png`);
    ctx.fake.addFile("Board.canvas");
    ctx.fake.vault.cachedRead.mockRejectedValueOnce(new Error("locked"));
    await remove("Note.md");
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
    expect(notices).toEqual([expect.stringContaining("Couldn't clean up attachments of Note.md")]);
    error.mockRestore();
  });

  it.each([
    ["a non-note", "Doc.pdf", `${ROOT}/Doc.pdf/Pic.png`],
    ["a note inside the root", `${ROOT}/Doc/Drawing.md`, `${ROOT}/${ROOT}/Doc/Drawing/Pic.png`],
  ])("leaves attachments alone when deleting %s", async (_name, file, attachment) => {
    ctx.fake.addFile(file);
    ctx.fake.addFile(attachment);
    await remove(file);
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
    expect(ctx.fake.files.has(attachment)).toBe(true);
  });

  it("reports a failed trash and still runs later cleanups", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.fake.addFile("One.md");
    ctx.fake.addFile(`${ROOT}/One/A.png`);
    ctx.fake.addFile(`${ROOT}/One/B.png`);
    ctx.fake.addFile("Two.md");
    ctx.fake.addFile(`${ROOT}/Two/Pic.png`);
    ctx.fake.fileManager.trashFile.mockRejectedValueOnce(new Error("locked"));
    await ctx.fake.vault.delete(ctx.fake.files.get("One.md")!);
    await ctx.fake.vault.delete(ctx.fake.files.get("Two.md")!);
    await settle();

    expect(notices).toEqual([expect.stringContaining("Couldn't clean up attachments of One.md")]);
    expect(ctx.fake.files.has(`${ROOT}/Two/Pic.png`)).toBe(false);
    error.mockRestore();
  });

  it("cleans up a note that was renamed and then deleted straight away", async () => {
    const note = ctx.fake.addFile("Old.md");
    ctx.fake.addFile(`${ROOT}/Old/Pic.png`);
    ctx.fake.rename(note, "New.md");
    await ctx.fake.vault.delete(note);
    await settle();

    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(ctx.fake.files.has(`${ROOT}/New/Pic.png`)).toBe(false);
    expect(ctx.fake.files.has(`${ROOT}/Old`)).toBe(false);
    expect(ctx.fake.files.has(`${ROOT}/New`)).toBe(false);
  });

  it("keeps attachments a canvas shows under a name that differs in case", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Shown.png`);
    ctx.fake.addFile("Board.canvas", JSON.stringify({ nodes: [{ type: "file", file: `${ROOT}/note/SHOWN.png` }] }));
    await remove("Note.md");
    expect(ctx.fake.files.has(`${ROOT}/Note/Shown.png`)).toBe(true);
  });

  it("keeps notes and canvases that sit in the attachment folder", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    ctx.fake.addFile(`${ROOT}/Note/Sketch.md`);
    ctx.fake.addFile(`${ROOT}/Note/Drawing.canvas`);
    await remove("Note.md");
    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(ctx.fake.files.has(`${ROOT}/Note/Sketch.md`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Note/Drawing.canvas`)).toBe(true);
  });

  it("reads no canvases when the folder holds nothing to trash", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Child/Pic.png`);
    ctx.fake.addFile("Board.canvas");
    await remove("Note.md");
    expect(ctx.fake.vault.cachedRead).not.toHaveBeenCalled();
  });

  it("does not hold up renames while a delete settles", async () => {
    const doomed = ctx.fake.addFile("Gone.md");
    const note = ctx.fake.addFile("Old.md");
    ctx.fake.addFile(`${ROOT}/Old/Pic.png`);
    await ctx.fake.vault.delete(doomed);
    ctx.fake.rename(note, "New.md");
    await ctx.plugin.whenMovesSettled();
    expect(ctx.fake.files.has(`${ROOT}/New/Pic.png`)).toBe(true);
  });

  it("reads the attachment root after the delete settles", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    ctx.fake.addFile("Files/Note/Pic.png");
    await ctx.fake.vault.delete(ctx.fake.files.get("Note.md")!);
    ctx.plugin.settings.attachmentRoot = "Files";
    await settle();
    expect(ctx.fake.files.has(`${ROOT}/Note/Pic.png`)).toBe(true);
    expect(ctx.fake.files.has("Files/Note/Pic.png")).toBe(false);
  });

  it("keeps everything while a note isn't indexed, until the cache resolves", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    ctx.fake.addFile("Moved.md");
    ctx.fake.unindexed.add("Moved.md");
    await ctx.fake.vault.delete(ctx.fake.files.get("Note.md")!);
    await vi.advanceTimersByTimeAsync(SETTLE_MS);
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();

    ctx.fake.resolve("Moved.md");
    await ctx.plugin.whenMovesSettled();
    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(ctx.fake.resolvedListeners.size).toBe(0);
  });

  it("keeps everything when the cache never finishes indexing", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    ctx.fake.addFile("Moved.md");
    ctx.fake.unindexed.add("Moved.md");
    await remove("Note.md");
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
    expect(ctx.fake.files.has(`${ROOT}/Note/Pic.png`)).toBe(true);
    expect(ctx.fake.resolvedListeners.size).toBe(0);
  });

  it("never deletes the root folder, even when its case differs from the setting", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    const noteFolder = ctx.fake.files.get(`${ROOT}/Note`) as TFolder;
    const rootInOtherCase = ctx.fake.addFolder(ROOT.toLowerCase());
    noteFolder.parent = rootInOtherCase;
    await remove("Note.md");
    expect(ctx.fake.files.has(`${ROOT}/Note`)).toBe(false);
    expect(ctx.fake.files.has(ROOT.toLowerCase())).toBe(true);
  });

  it("keeps a folder that still holds hidden files", async () => {
    ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${ROOT}/Note/Pic.png`);
    ctx.fake.addHiddenFile(`${ROOT}/Note`, ".sync-marker");
    await remove("Note.md");
    expect(ctx.fake.fileManager.trashFile).toHaveBeenCalledTimes(1);
    expect(ctx.fake.files.has(`${ROOT}/Note`)).toBe(true);
  });
});

describe("Obsidian internals", () => {
  it("leaves saving alone when an internal method is missing", async () => {
    const fake = new FakeApp();
    Object.assign(fake, { saveAttachment: undefined });
    const original = fake.vault.getAvailablePathForAttachments;
    await new HeadingAttachmentsPlugin(fake as unknown as App, {} as never).onload();
    expect(fake.vault.getAvailablePathForAttachments).toBe(original);
    expect(fake.saveAttachment).toBeUndefined();
  });

  it("ignores vault events until the layout is ready", async () => {
    const { fake } = await setup({ layoutReady: false });
    expect(fake.vault.on).not.toHaveBeenCalled();
    fake.becomeLayoutReady();
    expect(fake.vault.on).toHaveBeenCalledWith("rename", expect.any(Function));
    expect(fake.vault.on).toHaveBeenCalledWith("delete", expect.any(Function));
  });

  it("does not register vault events when unloaded before the layout is ready", async () => {
    const { fake, plugin } = await setup({ layoutReady: false });
    plugin.unload();
    fake.becomeLayoutReady();
    expect(fake.vault.on).not.toHaveBeenCalled();
  });

  it("cancels cleanups still settling when unloaded", async () => {
    vi.useFakeTimers();
    try {
      const { fake, plugin } = await setup();
      fake.addFile("Note.md");
      fake.addFile(`${ROOT}/Note/Pic.png`);
      await fake.vault.delete(fake.files.get("Note.md")!);
      plugin.unload();
      expect(vi.getTimerCount()).toBe(0);
      await vi.runAllTimersAsync();
      expect(fake.fileManager.trashFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs no queued moves or cleanups after unload", async () => {
    vi.useFakeTimers();
    try {
      const { fake, plugin } = await setup();
      const moved = fake.addFile("Old.md");
      fake.addFile(`${ROOT}/Old/Pic.png`);
      const deleted = fake.addFile("Gone.md");
      fake.addFile(`${ROOT}/Gone/Pic.png`);

      fake.rename(moved, "New.md");
      const deleting = fake.vault.delete(deleted);
      plugin.unload();
      await deleting;
      const settled = plugin.whenMovesSettled();
      await vi.runAllTimersAsync();
      await settled;

      expect(fake.fileManager.renameFile).not.toHaveBeenCalled();
      expect(fake.fileManager.trashFile).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("settings", () => {
  const load = async (data: unknown) => {
    const plugin = new HeadingAttachmentsPlugin(new FakeApp() as unknown as App, {} as never);
    plugin.loadData = async () => data;
    await plugin.onload();
    return plugin.settings;
  };
  const defaults = { attachmentRoot: ROOT, convertImagesToJpeg: true, jpegQuality: 0.8 };

  it("uses the defaults without saved data", async () => {
    expect(await load(null)).toEqual(defaults);
    expect(await load("junk")).toEqual(defaults);
  });

  it("keeps valid saved values", async () => {
    const saved = { attachmentRoot: "Files/Att", convertImagesToJpeg: false, jpegQuality: 0.5 };
    expect(await load(saved)).toEqual(saved);
  });

  it.each(["", "  ", "/", 5, null, "../x", "a/./b", ".obsidian/x", "a/.hidden", "a\\b"])(
    "falls back to the default root for %j, so sibling notes stay put",
    async (root) => {
      const { fake, plugin } = await setup({ data: { attachmentRoot: root } });
      expect(plugin.settings.attachmentRoot).toBe(ROOT);

      const note = fake.addFile("Projects.md");
      fake.addFile("Projects/Plan.md");
      fake.rename(note, "Archive.md");
      await plugin.whenMovesSettled();
      expect(fake.files.has("Projects/Plan.md")).toBe(true);
      expect(fake.fileManager.renameFile).not.toHaveBeenCalled();
    },
  );

  it("normalizes a saved root", async () => {
    expect((await load({ attachmentRoot: " /Files//Att/ " })).attachmentRoot).toBe("Files/Att");
  });

  it.each(["yes", 1, null])("falls back to the default conversion setting for %j", async (value) => {
    expect((await load({ convertImagesToJpeg: value })).convertImagesToJpeg).toBe(true);
  });

  it.each([
    [Number.NaN, 0.8],
    ["0.5", 0.8],
    [Infinity, 0.8],
    [5, 1],
    [0, 0.1],
    [-1, 0.1],
  ])("reads a saved JPEG quality of %j as %j", async (value, expected) => {
    expect((await load({ jpegQuality: value })).jpegQuality).toBe(expected);
  });

  it("saves one at a time, in call order", async () => {
    const { plugin } = await setup();
    const events: string[] = [];
    let count = 0;
    plugin.saveData = async () => {
      const id = ++count;
      events.push(`start ${id}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end ${id}`);
    };
    await Promise.all([plugin.saveSettings(), plugin.saveSettings()]);
    expect(events).toEqual(["start 1", "end 1", "start 2", "end 2"]);
  });

  it("keeps saving after a failed save", async () => {
    const { plugin } = await setup();
    plugin.saveData = vi.fn().mockRejectedValueOnce(new Error("disk full")).mockResolvedValue(undefined);
    await expect(plugin.saveSettings()).rejects.toThrow("disk full");
    await expect(plugin.saveSettings()).resolves.toBeUndefined();
  });
});

describe("converting images", () => {
  const original = new ArrayBuffer(8);
  const jpeg = new ArrayBuffer(4);
  const paste = (extension: string) =>
    (ctx.fake as unknown as App).saveAttachment("Pasted image", extension, original);
  let ctx: Context;

  beforeEach(async () => {
    vi.mocked(convertToJpeg).mockReset().mockResolvedValue(jpeg);
    ctx = await setup();
    ctx.plugin.settings.convertImagesToJpeg = true;
    ctx.fake.openNote("Note.md", "# Heading", 0);
  });

  it("saves converted images as .jpg at the configured quality", async () => {
    await paste("PNG");
    expect(convertToJpeg).toHaveBeenCalledWith(original, "image/png", 0.8);
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.jpg`]);
    expect(ctx.fake.savedData).toEqual([jpeg]);
  });

  it("keeps the original when the JPEG would be larger", async () => {
    vi.mocked(convertToJpeg).mockResolvedValue(new ArrayBuffer(16));
    await paste("png");
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.png`]);
    expect(ctx.fake.savedData).toEqual([original]);
  });

  it.each(["jpg", "jpeg", "gif", "svg", "pdf"])("keeps %s files as they are", async (extension) => {
    await paste(extension);
    expect(convertToJpeg).not.toHaveBeenCalled();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.${extension}`]);
  });

  it("keeps animated images as they are", async () => {
    const animatedWebp = new Uint8Array(21);
    animatedWebp.set([..."VP8X"].map((c) => c.charCodeAt(0)), 12);
    animatedWebp[20] = 0x02;
    await (ctx.fake as unknown as App).saveAttachment("Pasted image", "webp", animatedWebp.buffer);
    expect(convertToJpeg).not.toHaveBeenCalled();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.webp`]);
  });

  it("saves in paste order when an earlier conversion is slower", async () => {
    let finishFirst: (data: ArrayBuffer) => void = () => {};
    vi.mocked(convertToJpeg)
      .mockImplementationOnce(() => new Promise((resolve) => (finishFirst = resolve)))
      .mockResolvedValueOnce(new ArrayBuffer(2));
    const saves = Promise.all([paste("png"), paste("png")]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    finishFirst(jpeg);
    await saves;
    expect(ctx.fake.savedData.map((data) => data.byteLength)).toEqual([4, 2]);
  });

  it("keeps the original format when turned off", async () => {
    ctx.plugin.settings.convertImagesToJpeg = false;
    await paste("png");
    expect(convertToJpeg).not.toHaveBeenCalled();
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.png`]);
  });

  it("saves the original image when conversion fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(convertToJpeg).mockRejectedValue(new Error("corrupt"));
    await paste("png");
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Heading.png`]);
    expect(ctx.fake.savedData).toEqual([original]);
    error.mockRestore();
  });
});
