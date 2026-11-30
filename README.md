# Heading Attachments

An Obsidian plugin that does three things:

- Stores each note's attachments in `<root>/<note folder>/<note name>/`.
- Names each attachment after the heading above the cursor, such as `Virtualisation.jpg`.
- Converts images to JPEG.

Details:

- AVIF, BMP, PNG and WebP images are saved as JPEG at 0.8 quality, with transparency on white, unless the JPEG would be larger. JPEG, GIF, SVG and animated images stay as they are. You can change this in the plugin's settings.
- Duplicates become `Virtualisation-1.jpg`.
- With no usable heading, or in reading view, the note's name is used instead.
- Canvases keep their extension in the folder name, such as `Plan.canvas/`, so they don't share a folder with `Plan.md`.
- Renaming or moving a note moves its attachments too, and Obsidian updates the links.
- Deleting a note trashes its attachments, following the vault's trash setting, except those another note links to.
- The root defaults to `99 - Meta/01 - Attachments` and can be changed in the plugin's settings.

## Install

With [Nix](https://nixos.org), enter the development shell first. It provides Node.js. If you use direnv, run `direnv allow` once instead, and the shell loads automatically.

```bash
nix develop
```

Then build the plugin:

```bash
npm install
npm run build
```

Copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/heading-attachments/`, then enable the plugin.

Don't run this alongside Custom Attachment Location or Advanced Rename and Delete Handler, because they handle the same attachment saves and renames.

## Develop

```bash
npm test
```
