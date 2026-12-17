# Inline Kanban

Render a drag-and-drop kanban board *inside a normal Markdown note*, without turning the file into a board.

Most kanban plugins take over a whole file: the board is the file. Inline Kanban does the opposite. The board lives in a fenced code block, so the rest of the note — frontmatter, prose, embeds, links — stays ordinary Markdown and keeps working with every other plugin.

## Why

- The file stays `.md` with your own YAML frontmatter, untouched.
- One note can hold **several boards**, each with its own lanes.
- Board content is plain Markdown text: readable, diffable, survives a sync conflict.
- The card syntax is the same one the Kanban plugin uses, so existing boards can be pasted in.

## Usage

````markdown
```kanban
## To do
- [ ] Draft the introduction @{2026-12-08}
- [ ] Reply to reviewers #admin

## Doing (2)
- [ ] Rebuild the robustness table
  - [ ] Switch the clustering level
  - [ ] Rerun the placebo test

## Done
- [x] Submit the abstract
```
````

- `## Heading` starts a lane. Append `(3)` to set a work-in-progress limit.
- `- [ ] text` is a card. `- [x]` is a completed card.
- Indented `- [ ]` items under a card become nested sub-tasks with their own checkboxes.
- Inside the block, `Enter` only breaks the line and `Tab` / `Shift + Tab` indent or outdent by exactly one level, so a four-level tree stays aligned. The indentation unit (tab, 2 or 4 spaces) is detected per block and can be pinned in the settings.
- A due date can be written as `@{2026-12-08}`, `[due:: 2026-12-08]` or `📅 2026-12-08`. Cards get a date chip and a coloured left edge for overdue / today / later.

## Interactions

| Action | How |
|---|---|
| Complete a card | Click its checkbox (writes `[x]` back to the source line) |
| Edit card text | Double-click the card, `Enter` to save, `Esc` to cancel |
| Move a card | Drag it to another lane, or to another position |
| Add a card | `+ New card` at the bottom of a lane |
| Delete a card or lane | The `×` that appears on hover |
| Rename a lane | Click its title |
| Repair messy indentation | Command palette → `Inline Kanban: 规范化当前文件里看板的缩进` |

Every action rewrites only the lines inside the code block. Nothing outside the fence is touched.

## Settings

Settings → Community plugins → Inline Kanban:

- Show card checkbox
- Hide card counts in lane titles
- Lane width (default 272px)
- New cards at top / bottom of a lane
- New line trigger (`Enter` or `Shift + Enter`)
- Move tags to the card footer
- Sub-task indent unit (auto / tab / 2 spaces / 4 spaces)

## Installation

**Manual**: copy `manifest.json`, `main.js` and `styles.css` into `<vault>/.obsidian/plugins/inline-kanban/`, then enable it in Settings → Community plugins.

**BRAT**: add `RowenaZhanYe/obsidian-inline-kanban` as a beta plugin.

## Compatibility

The code block format matches the Kanban plugin's Markdown: `##` lanes, `- [ ]` cards, `@{YYYY-MM-DD}` dates. A whole Kanban board file can be pasted into a block; the `kanban-plugin` frontmatter header is preserved but ignored.

The block also works under the alias `ikb` if `kanban` is taken by another plugin.

## Limitations

- Lines inside the block that are neither `##` lanes nor cards are preserved in the file but not rendered.
- Cards cannot be dragged between two boards in the same note.
- No archiving, no per-file board settings, no "create note from card" — those need a board to own its file, which is exactly what this plugin avoids.
- Dragging is desktop-only; on touch screens cards can be checked but not moved.

## License

MIT
