import {
  App,
  MarkdownView,
  Notice,
  Plugin,
  PluginSettingTab,
  Setting,
  TAbstractFile,
  TFile,
  TFolder,
  Vault,
  normalizePath,
} from "obsidian";
import { convertToJpeg, getConvertibleMimeType, isAnimated } from "./jpeg";
import { findHeadingAbove, getAttachmentFolder, isInsideFolder, sanitizeFileName } from "./paths";

const NOTE_EXTENSIONS = new Set(["md", "canvas"]);
const DUPLICATE_SEPARATOR = "-";

interface Settings {
  attachmentRoot: string;
  convertImagesToJpeg: boolean;
  jpegQuality: number;
}

const DEFAULT_SETTINGS: Settings = {
  attachmentRoot: "99 - Meta/01 - Attachments",
  convertImagesToJpeg: true,
  jpegQuality: 0.8,
};

/** An empty root would make a note's attachment folder its same-named sibling folder of notes. */
function toAttachmentRoot(value: string): string {
  const root = normalizePath(value.trim());
  return root === "/" ? DEFAULT_SETTINGS.attachmentRoot : root;
}

// Undocumented internals that Obsidian saves pasted and dropped attachments through; checked on load.
declare module "obsidian" {
  interface App {
    saveAttachment(name: string, extension: string, data: ArrayBuffer): Promise<TFile>;
  }
  interface Vault {
    getAvailablePathForAttachments(
      name: string,
      extension: string,
      source: TFile | null,
    ): Promise<string>;
    getAbstractFileByPathInsensitive(path: string): TAbstractFile | null;
  }
}

export default class HeadingAttachmentsPlugin extends Plugin {
  settings: Settings = { ...DEFAULT_SETTINGS };
  private moveQueue: Promise<void> = Promise.resolve();
  private saveQueue: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    this.settings = { ...DEFAULT_SETTINGS, ...(await this.loadData()) };
    this.settings.attachmentRoot = toAttachmentRoot(this.settings.attachmentRoot);
    this.addSettingTab(new HeadingAttachmentsSettingTab(this.app, this));

    if (
      typeof this.app.saveAttachment === "function" &&
      typeof this.app.vault.getAvailablePathForAttachments === "function"
    ) {
      this.patchAttachmentPath();
      this.patchAttachmentName();
    } else {
      new Notice(
        "Heading Attachments can't hook into this Obsidian version, so it only moves and cleans up attachments.",
      );
    }
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => this.handleRename(file, oldPath)),
    );
    this.registerEvent(this.app.vault.on("delete", (file) => this.handleDelete(file)));
  }

  /** Waits for attachment moves and cleanups started by renames and deletes so far. */
  whenMovesSettled(): Promise<void> {
    return this.moveQueue;
  }

  /** Runs file operations one at a time, reporting a failure without stopping later ones. */
  private enqueue(task: () => Promise<void>, failure: string): void {
    this.moveQueue = this.moveQueue.then(task).catch((error: unknown) => {
      console.error(failure, error);
      new Notice(`${failure}. See the console for details.`);
    });
  }

  private patchAttachmentPath(): void {
    const { vault } = this.app;
    const original = vault.getAvailablePathForAttachments;
    let active = true;
    const patched: typeof original = async (name, extension, source) => {
      if (!active || !source) return original.call(vault, name, extension, source);
      const folder = getAttachmentFolder(this.settings.attachmentRoot, source.path);
      await this.ensureFolder(folder);
      return this.getAvailablePath(folder, sanitizeFileName(name) || source.basename, extension);
    };
    vault.getAvailablePathForAttachments = patched;
    // Restore only if no other plugin has wrapped it since, so its wrapper keeps working.
    this.register(() => {
      active = false;
      if (vault.getAvailablePathForAttachments === patched) {
        vault.getAvailablePathForAttachments = original;
      }
    });
  }

  private patchAttachmentName(): void {
    const { app } = this;
    const original = app.saveAttachment;
    let active = true;
    const patched: typeof original = async (name, extension, data) => {
      if (!active) return original.call(app, name, extension, data);
      const attachmentName = this.getAttachmentName() ?? name;
      // One save at a time, in paste order, so each picks its free path after the previous one.
      const saved = this.saveQueue.then(async () => {
        const image = await this.convertImage(extension, data);
        return original.call(app, attachmentName, image.extension, image.data);
      });
      this.saveQueue = saved.then(
        () => {},
        () => {},
      );
      return saved;
    };
    app.saveAttachment = patched;
    this.register(() => {
      active = false;
      if (app.saveAttachment === patched) app.saveAttachment = original;
    });
  }

  /** Converts to JPEG when enabled and smaller; otherwise, or on failure, keeps the original so a paste is never lost. */
  private async convertImage(
    extension: string,
    data: ArrayBuffer,
  ): Promise<{ extension: string; data: ArrayBuffer }> {
    const mimeType = getConvertibleMimeType(extension);
    if (!this.settings.convertImagesToJpeg || !mimeType || isAnimated(data, mimeType)) {
      return { extension, data };
    }
    try {
      const jpeg = await convertToJpeg(data, mimeType, this.settings.jpegQuality);
      return jpeg.byteLength < data.byteLength ? { extension: "jpg", data: jpeg } : { extension, data };
    } catch (error) {
      console.error("Failed to convert image to JPEG", error);
      new Notice("Couldn't convert the image to JPEG, so it was saved as is.");
      return { extension, data };
    }
  }

  /** The heading above the cursor, else the note's name; null when the active file isn't a note. */
  private getAttachmentName(): string | null {
    const file = this.app.workspace.getActiveFile();
    if (!file || !NOTE_EXTENSIONS.has(file.extension)) return null;

    const { activeEditor } = this.app.workspace;
    const isReading = activeEditor instanceof MarkdownView && activeEditor.getMode() === "preview";
    if (activeEditor?.editor && activeEditor.file?.path === file.path && !isReading) {
      const { editor } = activeEditor;
      const heading = findHeadingAbove(editor.getValue().split("\n"), editor.getCursor().line);
      const name = heading && sanitizeFileName(heading);
      if (name) return name;
    }
    return file.basename;
  }

  private handleRename(file: TAbstractFile, oldPath: string): void {
    if (file instanceof TFolder) this.followRootRename(file.path, oldPath);

    const notes: [TFile, string][] = [];
    if (file instanceof TFile) {
      notes.push([file, oldPath]);
    } else if (file instanceof TFolder) {
      Vault.recurseChildren(file, (child) => {
        if (child instanceof TFile) {
          notes.push([child, oldPath + child.path.slice(file.path.length)]);
        }
      });
    }

    for (const [note, noteOldPath] of notes) {
      this.enqueue(
        () => this.moveAttachments(note, noteOldPath),
        `Couldn't move attachments of ${note.path}`,
      );
    }
  }

  private handleDelete(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    this.enqueue(
      () => this.trashUnlinkedAttachments(file),
      `Couldn't clean up attachments of ${file.path}`,
    );
  }

  /**
   * Trashes a deleted note's attachments that no other note links to, following the vault's
   * trash setting. Subfolders stay put, as in moves.
   */
  private async trashUnlinkedAttachments(note: TFile): Promise<void> {
    const root = this.settings.attachmentRoot;
    if (!NOTE_EXTENSIONS.has(note.extension) || isInsideFolder(note.path, root)) return;

    const folder = getAttachmentFolder(root, note.path);
    const source = this.app.vault.getAbstractFileByPath(folder);
    if (!(source instanceof TFolder)) return;

    const { resolvedLinks } = this.app.metadataCache;
    const isLinked = (path: string) =>
      Object.entries(resolvedLinks).some(
        ([from, targets]) => from !== note.path && targets[path] !== undefined,
      );
    for (const child of [...source.children]) {
      if (child instanceof TFile && !isLinked(child.path)) {
        await this.app.fileManager.trashFile(child);
      }
    }
    await this.removeEmptyFolders(folder);
  }

  /** Keeps the root setting pointing at the root after it, or a folder above it, is renamed. */
  private followRootRename(newPath: string, oldPath: string): void {
    const root = this.settings.attachmentRoot;
    if (!isInsideFolder(root, oldPath)) return;
    this.settings.attachmentRoot = newPath + root.slice(oldPath.length);
    this.saveData(this.settings).catch((error: unknown) => {
      console.error("Failed to save the renamed attachment root", error);
    });
  }

  /**
   * Moves file by file, because `renameFile` skips link updates for folders. Subfolders stay put:
   * they belong to the notes of a same-named note folder, whose renames arrive separately.
   */
  private async moveAttachments(note: TFile, oldPath: string): Promise<void> {
    const root = this.settings.attachmentRoot;
    if (!NOTE_EXTENSIONS.has(note.extension)) return;
    if (isInsideFolder(note.path, root) || isInsideFolder(oldPath, root)) return;

    const oldFolder = getAttachmentFolder(root, oldPath);
    const newFolder = getAttachmentFolder(root, note.path);
    if (oldFolder === newFolder) return;

    const source = this.app.vault.getAbstractFileByPath(oldFolder);
    if (!(source instanceof TFolder)) return;
    const attachments = source.children.filter((child): child is TFile => child instanceof TFile);
    if (attachments.length === 0) return;

    await this.ensureFolder(newFolder);
    for (const attachment of attachments) {
      const target = this.getAvailablePath(newFolder, attachment.basename, attachment.extension);
      await this.app.fileManager.renameFile(attachment, target);
    }
    await this.removeEmptyFolders(oldFolder);
  }

  private getAvailablePath(folder: string, name: string, extension: string): string {
    const toPath = (base: string) =>
      normalizePath(`${folder}/${base}${extension ? `.${extension}` : ""}`);
    let path = toPath(name);
    for (let i = 1; this.app.vault.getAbstractFileByPathInsensitive(path); i++) {
      path = toPath(`${name}${DUPLICATE_SEPARATOR}${i}`);
    }
    return path;
  }

  private async ensureFolder(folder: string): Promise<void> {
    let current = "";
    for (const part of folder.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (!this.app.vault.getAbstractFileByPathInsensitive(current)) {
        await this.app.vault.createFolder(current);
      }
    }
  }

  /** Clears the folders a move or delete left empty, up to but not including the attachment root. */
  private async removeEmptyFolders(start: string): Promise<void> {
    const root = this.settings.attachmentRoot;
    let folder = this.app.vault.getAbstractFileByPath(start);
    while (
      folder instanceof TFolder &&
      folder.children.length === 0 &&
      folder.path !== root &&
      isInsideFolder(folder.path, root)
    ) {
      const { parent } = folder;
      await this.app.vault.delete(folder);
      folder = parent;
    }
  }
}

class HeadingAttachmentsSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: HeadingAttachmentsPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    this.containerEl.empty();
    new Setting(this.containerEl)
      .setName("Attachment root folder")
      .setDesc("Each note's attachments go in <this folder>/<note folder>/<note name>.")
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_SETTINGS.attachmentRoot)
          .setValue(this.plugin.settings.attachmentRoot)
          .onChange(async (value) => {
            this.plugin.settings.attachmentRoot = toAttachmentRoot(value);
            await this.plugin.saveData(this.plugin.settings);
          }),
      );
    new Setting(this.containerEl)
      .setName("Convert images to JPEG")
      .setDesc(
        "Applies to still AVIF, BMP, PNG and WebP images, unless the JPEG would be larger. " +
          "Other images are kept as they are.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.convertImagesToJpeg).onChange(async (value) => {
          this.plugin.settings.convertImagesToJpeg = value;
          await this.plugin.saveData(this.plugin.settings);
        }),
      );
    new Setting(this.containerEl)
      .setName("JPEG quality")
      .setDesc("Higher keeps more detail but makes larger files.")
      .addSlider((slider) =>
        slider
          .setLimits(0.1, 1, 0.05)
          .setDynamicTooltip()
          .setValue(this.plugin.settings.jpegQuality)
          .onChange(async (value) => {
            this.plugin.settings.jpegQuality = value;
            await this.plugin.saveData(this.plugin.settings);
          }),
      );
  }
}
