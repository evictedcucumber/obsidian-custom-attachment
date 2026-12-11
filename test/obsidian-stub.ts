export class TAbstractFile {
  parent: TFolder | null = null;
  constructor(public path: string) {}
}
export class TFile extends TAbstractFile {
  get name() {
    return this.path.split("/").pop() ?? "";
  }
  get basename() {
    return this.name.replace(/\.[^.]*$/, "");
  }
  get extension() {
    return this.name.split(".").pop() ?? "";
  }
}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
}
export class Vault {
  static recurseChildren(root: TFolder, callback: (file: TAbstractFile) => void) {
    callback(root);
    for (const child of root.children) {
      if (child instanceof TFolder) Vault.recurseChildren(child, callback);
      else callback(child);
    }
  }
}
export class MarkdownView {
  getMode() {
    return "source";
  }
}
export class Plugin {
  private unloaders: (() => void)[] = [];
  constructor(public app: unknown) {}
  async loadData() {
    return null;
  }
  async saveData() {}
  addSettingTab() {}
  registerEvent() {}
  register(callback: () => void) {
    this.unloaders.push(callback);
  }
  unload() {
    for (const callback of this.unloaders) callback();
  }
}
export class PluginSettingTab {}
export class Setting {}
export const notices: string[] = [];
export class Notice {
  constructor(public message: string) {
    notices.push(message);
  }
}
export function normalizePath(path: string) {
  return path.split("/").filter(Boolean).join("/") || "/";
}
