# Heading Attachments

An Obsidian plugin that organises each note's attachments.

Key features:

- Stores each note's attachments in `<root>/<note folder>/<note name>/`.
- Names them after the heading above the cursor, with `-1` for duplicates and the note's name as the fallback.
- Converts still PNG, WebP, BMP and AVIF images to JPEG when that is smaller.
- Moves a note's attachments when it is renamed or moved.
- Trashes a deleted note's attachments, following the vault's trash setting, except those another note or canvas links to.

## Install

Optional: with [Nix](https://nixos.org), `nix develop` (or `direnv allow` once) provides Node.js.

```bash
nix develop
```

Then build the plugin:

```bash
npm ci
npm run build
```

Copy `main.js` and `manifest.json` to `<vault>/.obsidian/plugins/heading-attachments/`, then enable the plugin.

Don't run this alongside Custom Attachment Location or Advanced Rename and Delete Handler, because they handle the same attachment saves and renames.

## Develop

```bash
npm test
```
