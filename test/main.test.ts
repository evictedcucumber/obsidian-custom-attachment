import { beforeEach, describe, expect, it, vi } from "vitest";
import { App, MarkdownView, TAbstractFile, TFile, TFolder } from "obsidian";
import { convertToJpeg } from "../src/jpeg";
import HeadingAttachmentsPlugin from "../src/main";

vi.mock("../src/jpeg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/jpeg")>()),
  convertToJpeg: vi.fn(),
}));

const ROOT = "99 - Meta/01 - Attachments";

class FakeApp {
  files = new Map<string, TAbstractFile>();
  renameListener: (file: TAbstractFile, oldPath: string) => void = () => {};
  deleteListener: (file: TAbstractFile) => void = () => {};
  activeEditor: unknown = null;
  activeFile: TFile | null = null;
  saved: string[] = [];
  savedData: ArrayBuffer[] = [];

  vault = {
    on: (name: string, listener: (file: TAbstractFile, oldPath: string) => void) => {
      if (name === "rename") this.renameListener = listener;
      if (name === "delete") this.deleteListener = listener as (file: TAbstractFile) => void;
      return {};
    },
    getAbstractFileByPath: (path: string) => this.files.get(path) ?? null,
    getAbstractFileByPathInsensitive: (path: string) =>
      [...this.files.values()].find((f) => f.path.toLowerCase() === path.toLowerCase()) ?? null,
    createFolder: async (path: string) => {
      this.addFolder(path);
    },
    delete: async (file: TAbstractFile) => {
      this.files.delete(file.path);
      file.parent = this.detach(file);
    },
    getAvailablePathForAttachments: async (name: string, extension: string, _source: TFile | null) =>
      `core/${name}.${extension}`,
  };
  workspace = {
    getActiveFile: () => this.activeFile,
    get activeEditor() {
      return null as unknown;
    },
  };
  metadataCache = { resolvedLinks: {} as Record<string, Record<string, number>> };
  fileManager = {
    renameFile: vi.fn(async (file: TAbstractFile, path: string) => this.moveTo(file, path)),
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
    return parent;
  }
  moveTo(file: TAbstractFile, path: string) {
    this.detach(file);
    this.files.delete(file.path);
    file.path = path;
    this.files.set(path, file);
    this.link(file);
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
    const folder = new TFolder(path);
    this.files.set(path, folder);
    this.link(folder);
    return folder;
  }
  addFile(path: string): TFile {
    const file = new TFile(path);
    this.files.set(path, file);
    this.link(file);
    return file;
  }
  openNote(path: string, content: string, cursorLine: number) {
    const file = (this.files.get(path) as TFile | undefined) ?? this.addFile(path);
    this.activeFile = file;
    const editor = { getValue: () => content, getCursor: () => ({ line: cursorLine, ch: 0 }) };
    this.activeEditor = { editor, file };
    return file;
  }
}

async function setup() {
  const fake = new FakeApp();
  const plugin = new HeadingAttachmentsPlugin(fake as unknown as App, {} as never);
  await plugin.onload();
  plugin.settings.convertImagesToJpeg = false;
  const paste = (ext = "png") =>
    (fake as unknown as App).saveAttachment("Pasted image 2026", ext, new ArrayBuffer(0));
  return { fake, plugin, paste };
}

describe("saving attachments", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    ctx = await setup();
  });

  it("uses the note's folder and the heading above the cursor", async () => {
    ctx.fake.openNote("02 - Learn/Azure.md", "# First\ntext\n## Second\nhere", 3);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual([`${ROOT}/02 - Learn/Azure/Second.png`]);
  });

  it("numbers duplicates under one heading, case-insensitively", async () => {
    ctx.fake.openNote("Note.md", "# Same\ntext", 1);
    ctx.fake.addFile(`${ROOT}/Note/SAME.jpg`);
    await ctx.paste("jpg");
    await ctx.paste("jpg");
    expect(ctx.fake.saved).toEqual([`${ROOT}/Note/Same-1.jpg`, `${ROOT}/Note/Same-2.jpg`]);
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
    const view = Object.assign(new MarkdownView(), {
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

  it("restores Obsidian's methods on unload", async () => {
    ctx.plugin.unload();
    ctx.fake.openNote("Note.md", "# Heading", 0);
    await ctx.paste();
    expect(ctx.fake.saved).toEqual(["core/Pasted image 2026.png"]);
  });

  it("keeps a later plugin's wrappers on unload", async () => {
    const app = ctx.fake as unknown as App;
    const laterSave = async () => new TFile("later.png");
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
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    ctx = await setup();
  });
  const rename = async (note: TFile, path: string) => {
    const oldPath = note.path;
    ctx.fake.moveTo(note, path);
    ctx.fake.renameListener(note, oldPath);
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

  it("leaves subfolders belonging to a same-named note folder alone", async () => {
    const note = ctx.fake.addFile("Topic.md");
    ctx.fake.addFile(`${ROOT}/Topic/Own.png`);
    ctx.fake.addFile(`${ROOT}/Topic/Child/Theirs.png`);
    await rename(note, "Renamed.md");
    expect(ctx.fake.files.has(`${ROOT}/Renamed/Own.png`)).toBe(true);
    expect(ctx.fake.files.has(`${ROOT}/Topic/Child/Theirs.png`)).toBe(true);
  });

  it("moves attachments for every note in a renamed folder, even if child events also fire", async () => {
    const note = ctx.fake.addFile("Old/Sub/Note.md");
    ctx.fake.addFile(`${ROOT}/Old/Sub/Note/Pic.png`);
    const folder = ctx.fake.files.get("Old") as TFolder;
    ctx.fake.files.delete("Old");
    ctx.fake.files.delete("Old/Sub");
    folder.path = "New";
    const sub = folder.children[0] as TFolder;
    sub.path = "New/Sub";
    note.path = "New/Sub/Note.md";

    ctx.fake.renameListener(folder, "Old");
    ctx.fake.renameListener(note, "Old/Sub/Note.md");
    await ctx.plugin.whenMovesSettled();

    expect(ctx.fake.files.has(`${ROOT}/New/Sub/Note/Pic.png`)).toBe(true);
    expect(ctx.fake.fileManager.renameFile).toHaveBeenCalledTimes(1);
  });

  it("ignores renames of non-notes and of files inside the attachment root", async () => {
    const pdf = ctx.fake.addFile("Doc.pdf");
    ctx.fake.addFile(`${ROOT}/Doc/Pic.png`);
    await rename(pdf, "Paper.pdf");

    const drawing = ctx.fake.addFile(`${ROOT}/Doc/Drawing.md`);
    await rename(drawing, `${ROOT}/Doc/Sketch.md`);

    expect(ctx.fake.fileManager.renameFile).not.toHaveBeenCalled();
  });

  it.each([
    ["99 - Meta", "Meta", "Meta/01 - Attachments"],
    [ROOT, "Files", "Files"],
  ])("follows a rename of %s to %s", async (oldPath, newPath, newRoot) => {
    ctx.fake.renameListener(ctx.fake.addFolder(newPath), oldPath);
    expect(ctx.plugin.settings.attachmentRoot).toBe(newRoot);

    const note = ctx.fake.addFile("Note.md");
    ctx.fake.addFile(`${newRoot}/Note/Pic.png`);
    await rename(note, "Renamed.md");
    expect(ctx.fake.files.has(`${newRoot}/Renamed/Pic.png`)).toBe(true);
  });

  it("moves attachments of notes in a renamed folder that holds the root", async () => {
    ctx.fake.addFile("99 - Meta/Note.md");
    ctx.fake.addFile(`${ROOT}/99 - Meta/Note/Pic.png`);
    for (const file of [...ctx.fake.files.values()]) {
      if (!file.path.startsWith("99 - Meta")) continue;
      ctx.fake.files.delete(file.path);
      file.path = `Meta${file.path.slice("99 - Meta".length)}`;
      ctx.fake.files.set(file.path, file);
    }
    ctx.fake.renameListener(ctx.fake.files.get("Meta") as TFolder, "99 - Meta");
    await ctx.plugin.whenMovesSettled();

    expect(ctx.fake.files.has("Meta/01 - Attachments/Meta/Note/Pic.png")).toBe(true);
    expect(ctx.fake.fileManager.renameFile).toHaveBeenCalledTimes(1);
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

    const second = ctx.fake.addFile("Two.md");
    ctx.fake.addFile(`${ROOT}/Two/Pic.png`);
    await rename(second, "Two2.md");
    expect(ctx.fake.files.has(`${ROOT}/Two2/Pic.png`)).toBe(true);
    error.mockRestore();
  });
});

describe("deleting notes", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  beforeEach(async () => {
    ctx = await setup();
  });
  const remove = async (path: string) => {
    const note = ctx.fake.files.get(path) as TFile;
    await ctx.fake.vault.delete(note);
    ctx.fake.deleteListener(note);
    await ctx.plugin.whenMovesSettled();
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

  it("ignores deletes of non-notes and of notes inside the attachment root", async () => {
    ctx.fake.addFile("Doc.pdf");
    ctx.fake.addFile(`${ROOT}/Doc/Pic.png`);
    await remove("Doc.pdf");
    ctx.fake.addFile(`${ROOT}/Doc/Drawing.md`);
    ctx.fake.addFile(`${ROOT}/${ROOT}/Doc/Drawing/Pic.png`);
    await remove(`${ROOT}/Doc/Drawing.md`);
    expect(ctx.fake.fileManager.trashFile).not.toHaveBeenCalled();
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
});

describe("attachment root setting", () => {
  it.each(["", "  ", "/"])("falls back to the default for %j, so sibling notes stay put", async (root) => {
    const fake = new FakeApp();
    const plugin = new HeadingAttachmentsPlugin(fake as unknown as App, {} as never);
    plugin.loadData = async () => ({ attachmentRoot: root });
    await plugin.onload();
    expect(plugin.settings.attachmentRoot).toBe(ROOT);

    const note = fake.addFile("Projects.md");
    fake.addFile("Projects/Plan.md");
    fake.moveTo(note, "Archive.md");
    fake.renameListener(note, "Projects.md");
    await plugin.whenMovesSettled();
    expect(fake.files.has("Projects/Plan.md")).toBe(true);
    expect(fake.fileManager.renameFile).not.toHaveBeenCalled();
  });
});

describe("converting images", () => {
  const original = new ArrayBuffer(8);
  const jpeg = new ArrayBuffer(4);
  const paste = (extension: string) =>
    (ctx.fake as unknown as App).saveAttachment("Pasted image", extension, original);
  let ctx: Awaited<ReturnType<typeof setup>>;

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
