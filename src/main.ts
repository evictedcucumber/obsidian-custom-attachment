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
// Lets an external delete-then-recreate (git, sync, atomic save) show up before cleaning up.
const DELETE_SETTLE_MS = 2000;
// How long a cleanup waits for the metadata cache to index every note before it gives up.
const METADATA_READY_TIMEOUT_MS = 30_000;
const MIN_JPEG_QUALITY = 0.1;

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

/**
 * Null for anything but a plain vault folder path. An empty root would make a note's attachment
 * folder its same-named sibling folder of notes, and dot folders such as `.obsidian` are hidden.
 */
function parseAttachmentRoot(value: unknown): string | null {
  if (typeof value !== "string" || value.includes("\\")) return null;
  const root = normalizePath(value.trim());
  const isPlain = root !== "/" && root.split("/").every((segment) => !segment.startsWith("."));
  return isPlain ? root : null;
}

function toAttachmentRoot(value: unknown): string {
  return parseAttachmentRoot(value) ?? DEFAULT_SETTINGS.attachmentRoot;
}

/** Keeps each saved field only if it has the right type. */
function parseSettings(data: unknown): Settings {
  const saved = (data ?? {}) as Record<string, unknown>;
  const { convertImagesToJpeg, jpegQuality } = saved;
  return {
    attachmentRoot: toAttachmentRoot(saved.attachmentRoot),
    convertImagesToJpeg:
      typeof convertImagesToJpeg === "boolean"
        ? convertImagesToJpeg
        : DEFAULT_SETTINGS.convertImagesToJpeg,
    jpegQuality:
      typeof jpegQuality === "number" && Number.isFinite(jpegQuality)
        ? Math.min(1, Math.max(MIN_JPEG_QUALITY, jpegQuality))
        : DEFAULT_SETTINGS.jpegQuality,
  };
}

// Undocumented internals that Obsidian saves pasted and dropped attachments through. onload hooks
// in only if saveAttachment and getAvailablePathForAttachments exist; the last one has a fallback.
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
    getAbstractFileByPathInsensitive?(path: string): TAbstractFile | null;
  }
}

export default class HeadingAttachmentsPlugin extends Plugin {
  settings: Settings = { ...DEFAULT_SETTINGS };
  private moveQueue: Promise<void> = Promise.resolve();
  private saveQueue: Promise<void> = Promise.resolve();
  private settingsQueue: Promise<void> = Promise.resolve();
  private unloaded = false;
  private readonly settleTimers = new Set<ReturnType<typeof setTimeout>>();

  async onload(): Promise<void> {
    this.register(() => {
      this.unloaded = true;
      for (const timer of this.settleTimers) clearTimeout(timer);
      this.settleTimers.clear();
    });
    this.settings = parseSettings(await this.loadData());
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
    // After layout, so the vault's startup events aren't taken for renames and deletes.
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => this.handleRename(file, oldPath)),
      );
      this.registerEvent(this.app.vault.on("delete", (file) => this.handleDelete(file)));
    });
  }

  /** Saves the settings one at a time, in call order. */
  saveSettings(): Promise<void> {
    const saved = this.settingsQueue.then(() => this.saveData(this.settings));
    this.settingsQueue = saved.catch(() => {});
    return saved;
  }

  /** @internal Test hook: waits for the moves and cleanups queued so far; a delete queues its cleanup after its settle delay. */
  whenMovesSettled(): Promise<void> {
    return this.moveQueue;
  }

  /** Runs file operations one at a time, reporting a failure without stopping later ones. */
  private enqueue(task: () => Promise<void>, failure: string): void {
    this.moveQueue = this.moveQueue
      .then(() => (this.unloaded ? undefined : task()))
      .catch((error: unknown) => {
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
      const heading = findHeadingAbove(editor.getValue().split(/\r?\n/), editor.getCursor().line);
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

  /** Queues the cleanup after a delay, outside the queue so it doesn't hold up moves. */
  private handleDelete(file: TAbstractFile): void {
    if (!(file instanceof TFile)) return;
    const timer = setTimeout(() => {
      this.settleTimers.delete(timer);
      this.enqueue(
        () => this.trashUnlinkedAttachments(file),
        `Couldn't clean up attachments of ${file.path}`,
      );
    }, DELETE_SETTLE_MS);
    this.settleTimers.add(timer);
  }

  /**
   * Trashes a deleted note's attachments that nothing else links to, following the vault's trash
   * setting. Keeps everything if the note is back or links aren't indexed yet. Subfolders and
   * notes stay put, as in moves.
   */
  private async trashUnlinkedAttachments(note: TFile): Promise<void> {
    if (!NOTE_EXTENSIONS.has(note.extension)) return;
    if (!(await this.isMetadataReady()) || this.unloaded) return;

    const root = this.settings.attachmentRoot;
    if (isInsideFolder(note.path, root) || this.app.vault.getAbstractFileByPath(note.path)) return;

    const folder = getAttachmentFolder(root, note.path);
    const source = this.app.vault.getAbstractFileByPath(folder);
    if (!(source instanceof TFolder)) return;

    const attachments = source.children.filter(
      (child): child is TFile => child instanceof TFile && !NOTE_EXTENSIONS.has(child.extension),
    );
    if (attachments.length > 0) {
      const linked = await this.getLinkedPaths(note.path);
      for (const attachment of attachments) {
        if (!linked.has(attachment.path.toLowerCase())) {
          await this.app.fileManager.trashFile(attachment);
        }
      }
    }
    await this.removeEmptyFolders(folder);
  }

  /**
   * A note moved outside Obsidian arrives as a delete and a create, and its links count only once
   * it's indexed, so wait for the cache to cover every note, up to a limit.
   */
  private async isMetadataReady(): Promise<boolean> {
    const { vault, metadataCache } = this.app;
    const isReady = () => vault.getMarkdownFiles().every((file) => metadataCache.getFileCache(file));
    if (isReady()) return true;

    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        metadataCache.offref(ref);
        resolve();
      };
      const ref = metadataCache.on("resolved", () => isReady() && done());
      const timer = setTimeout(done, METADATA_READY_TIMEOUT_MS);
    });
    return isReady();
  }

  /** Lower-cased paths that sources other than `exceptPath` link to, including canvas file nodes. */
  private async getLinkedPaths(exceptPath: string): Promise<Set<string>> {
    const linked = new Set<string>();
    for (const [from, targets] of Object.entries(this.app.metadataCache.resolvedLinks)) {
      if (from === exceptPath) continue;
      for (const target of Object.keys(targets)) linked.add(target.toLowerCase());
    }
    for (const file of this.app.vault.getFiles()) {
      if (file.extension !== "canvas") continue;
      for (const path of await this.readCanvasFiles(file)) linked.add(path.toLowerCase());
    }
    return linked;
  }

  /** The files a canvas shows; none for a canvas that isn't valid JSON. */
  private async readCanvasFiles(canvas: TFile): Promise<string[]> {
    let data: { nodes?: unknown } | null;
    try {
      data = JSON.parse(await this.app.vault.cachedRead(canvas));
    } catch (error) {
      if (error instanceof SyntaxError) return [];
      throw error;
    }
    const nodes = Array.isArray(data?.nodes) ? (data.nodes as unknown[]) : [];
    return nodes.flatMap((node) => {
      const { type, file } = (node ?? {}) as { type?: unknown; file?: unknown };
      return type === "file" && typeof file === "string" ? [file] : [];
    });
  }

  /** Keeps the root setting pointing at the root after it, or a folder above it, is renamed. */
  private followRootRename(newPath: string, oldPath: string): void {
    const root = this.settings.attachmentRoot;
    if (root !== oldPath && !root.startsWith(`${oldPath}/`)) return;
    this.settings.attachmentRoot = newPath + root.slice(oldPath.length);
    this.saveSettings().catch((error: unknown) => {
      console.error("Failed to save the renamed attachment root", error);
      new Notice("Couldn't save the renamed attachment root. See the console for details.");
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
      const target = this.getAvailablePath(
        newFolder,
        attachment.basename,
        attachment.extension,
        attachment,
      );
      await this.app.fileManager.renameFile(attachment, target);
    }
    await this.removeEmptyFolders(oldFolder);
  }

  /** A path in `folder` that nothing else takes, ignoring case; `moving` doesn't count as taking it. */
  private getAvailablePath(
    folder: string,
    name: string,
    extension: string,
    moving?: TAbstractFile,
  ): string {
    const toPath = (base: string) =>
      normalizePath(`${folder}/${base}${extension ? `.${extension}` : ""}`);
    const isTaken = (path: string) => {
      const existing = this.findIgnoringCase(path);
      return existing !== null && existing !== moving;
    };
    let path = toPath(name);
    for (let i = 1; isTaken(path); i++) {
      path = toPath(`${name}${DUPLICATE_SEPARATOR}${i}`);
    }
    return path;
  }

  /** Obsidian's internal lookup, or a scan of the vault where it's missing. */
  private findIgnoringCase(path: string): TAbstractFile | null {
    const { vault } = this.app;
    if (typeof vault.getAbstractFileByPathInsensitive === "function") {
      return vault.getAbstractFileByPathInsensitive(path);
    }
    const lowerPath = path.toLowerCase();
    return vault.getAllLoadedFiles().find((file) => file.path.toLowerCase() === lowerPath) ?? null;
  }

  /**
   * Checks case-sensitively so `root/notes` is created beside `root/Notes` on a case-sensitive
   * disk. Creating can fail because the folder just appeared (or exists in another case on a
   * case-insensitive disk), which is fine.
   */
  private async ensureFolder(folder: string): Promise<void> {
    let current = "";
    for (const part of folder.split("/").filter(Boolean)) {
      current = current ? `${current}/${part}` : part;
      if (this.app.vault.getAbstractFileByPath(current)) continue;
      try {
        await this.app.vault.createFolder(current);
      } catch (error) {
        if (!this.findIgnoringCase(current)) throw error;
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
      folder.path.toLowerCase() !== root.toLowerCase() &&
      isInsideFolder(folder.path, root)
    ) {
      // The vault index doesn't list hidden files, which deleting the folder would destroy.
      const listing = await this.app.vault.adapter.list(folder.path);
      if (listing.files.length > 0 || listing.folders.length > 0) return;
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
      .addText((text) => {
        text
          .setPlaceholder(DEFAULT_SETTINGS.attachmentRoot)
          .setValue(this.plugin.settings.attachmentRoot);
        // On blur or Enter, not per keystroke, so a half-typed path never becomes the root.
        text.inputEl.addEventListener("change", async () => {
          const root = parseAttachmentRoot(text.getValue());
          if (root === null) {
            new Notice("The attachment root must be a vault folder path, without dot folders.");
            text.setValue(this.plugin.settings.attachmentRoot);
            return;
          }
          text.setValue(root);
          this.plugin.settings.attachmentRoot = root;
          await this.plugin.saveSettings();
        });
      });
    new Setting(this.containerEl)
      .setName("Convert images to JPEG")
      .setDesc(
        "Applies to still AVIF, BMP, PNG and WebP images, unless the JPEG would be larger. " +
          "Other images are kept as they are.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.convertImagesToJpeg).onChange(async (value) => {
          this.plugin.settings.convertImagesToJpeg = value;
          await this.plugin.saveSettings();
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
            await this.plugin.saveSettings();
          }),
      );
  }
}
