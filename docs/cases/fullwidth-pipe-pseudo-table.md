# Case Study: From 24 Fullwidth Bars to a 3 × 8 Native Table

## Summary

A Card 2.0 reply was supposed to present an eight-row comparison matrix with
three or four attributes per row. The rendered card contained no table at all:
it was one dense Markdown block with **24 fullwidth vertical bars (`｜`,
U+FF5C)** hand-written into bullet lines. The Card 2.0 pipeline preserved the
text faithfully, so nothing was corrupted — the table had never existed in the
input.

This case records the root cause, the before/after comparison, and the
three-layer nudge now shipped in the library so agents choose a real table
instead of building one out of punctuation.

## What happened

- The upstream authoring brief said "avoid wide tables". The authoring agent
  generalized that into "use no tables" and switched to single-line pseudo-table
  rows such as `- Item A｜metric: value｜status: measurable｜gap: none`.
- In the original reply draft (83 lines, 10,896 characters), the Markdown had
  **0 ASCII pipes (`|`), 24 fullwidth pipes (`｜`), and no fenced code**. The
  rendered Card 2.0 payload had exactly **one `markdown` element and zero
  `table` elements**, with `warnings: []` because the library had no rule that
  recognized fullwidth-bar pseudo-tables.
- The renderer was not at fault. Card 2.0 reply tables are parsed only from
  standard GitHub-Flavored Markdown pipe tables: an ASCII `|` header row, a
  matching delimiter row, and at least one data row. Fullwidth bars are
  ordinary text and are passed through verbatim.

## Root cause

Three factors combined:

1. **A negative contract was too broad.** "No wide tables" was read as "no
   tables", so the authoring agent avoided the one construct that would have
   rendered best.
2. **There was no positive example or feedback.** A dry-run of the draft
   returned `ok: true` and `warnings: []`, giving no hint that the comparison
   data was being flattened into prose.
3. **The media layer did not recognize the workaround.** Generic pipe-table
   validation only looked for ASCII `|`, so fullwidth separators were invisible
   to every validator and warning path.

## Before and after

| Aspect | Before: fullwidth pipe pseudo-table | After: standard GFM table |
| --- | --- | --- |
| Authoring shape | 8 bullet lines with hand-written `｜` separators | Native Card 2.0 `table` element, 3 columns × 8 rows |
| Markdown input | 24 fullwidth pipes (U+FF5C), 0 ASCII pipes | ASCII pipe header, delimiter row, and data rows |
| Card 2.0 elements | 1 Markdown block (10,896 chars) | Markdown lead-in + `table` element (first column frozen) |
| Scanability | Column boundaries drift with variable text length | Fixed columns, aligned rows, native pagination at 10 rows |
| Feedback loop | None; `warnings: []` | `FULLWIDTH_PIPE_PSEUDO_TABLE` on pseudo-table input; clean `warnings: []` after conversion |

The converted Markdown looked like this:

```markdown
| Dimension | Data and measurability | Recommendation |
| --- | --- | --- |
| Item A | 24 records; minor schema work | Keep as process indicator |
| Item B | 11 rows; no structured outcome | Defer until fields exist |
```

On the Card 2.0 side that becomes one `table` element with three columns,
eight rows, `data_type: "lark_md"` cells, a 10-row page size, and automatic
first-column freeze because the table has three columns.

## Why a native table is better here

An eight-row by three-or-four-column comparison matrix is structurally tabular:
every row has the same fields, cells are short phrases or numbers, and readers
compare down a column or across a row. A native table gives that structure for
free.

The library's adaptive table policy keeps this predictable:

- `native_table` is the default when the profile supports it and hard limits
  are not exceeded (≤ 50 columns, ≤ 100 rows, ≤ 5 tables per card, no fenced
  code in cells).
- Three or more columns auto-freeze the first column; widths use `px_scroll`
  within 100–260 px and paginate at 10 rows.
- `kv_cards` is a fallback for explicit opt-in, unsupported profiles, or hard
  limit violations — not a response to ordinary medium/long text.

### When to use a table, and when not to

- **Use a narrow table**: up to about 3 columns on mobile (4 when necessary),
  up to 10–15 rows, each cell a short phrase, number, or status, and every row
  sharing the same columns.
- **Use a grouped bullet list instead**: more than 4–5 columns, cells that need
  multi-line explanation or several sub-points, heterogeneous row shapes,
  narrative cause-and-effect, or embedded code blocks.
- **For decision and receipt cards**: pass tabular data through
  `request.tables[]` (`TableSpec`) so the same native table is used on the live
  card and all locked/receipt variants. Do not paste a matrix into `summary`
  or `detail_markdown` as hand-built columns.

## Three-layer reverse nudge

Instead of asking authors to simply "remember to use tables", the fix makes
the correct path the easiest path at three layers.

### 1. Caller and dispatch contract

Replace a blanket "no wide tables" instruction with a positive, testable rule:

- Comparison data should use a standard GFM table with ASCII `|` (header,
  delimiter, data rows), ideally three columns or fewer.
- Prefer a grouped list when columns exceed four or cells need sentences.
- Never build column layouts with fullwidth vertical bars.
- For decision and receipt cards, put tabular data in `request.tables[]`.
- Treat `--dry-run` as a check: comparison replies should return `warnings: []`
  and produce a `table` element.

### 2. Media layer: non-mutating detection

`normalizeMarkdownForCard` now scans outside fenced code for lines that use two
or more fullwidth `｜` (U+FF5C) or box-drawing `│` (U+2502) separators to form
three or more non-empty cells. Lines that already contain ASCII pipes are left
to normal GFM table validation, and inline code spans are ignored. The check is
warn-only and idempotent: input Markdown is never rewritten.

When a match is found the reply path emits
`{ code: "FULLWIDTH_PIPE_PSEUDO_TABLE", count, message, suggestion }`. The
decision-card pipeline runs the same detector on `summary` and
`detail_markdown`, adds a `field` marker, and surfaces the warning in CLI and
MCP dry-run/live results. The suggestion points to a narrow GFM table in
Markdown replies, a grouped bullet list for long prose, or `request.tables[]`
for decision/receipt cards.

Being non-mutating is deliberate: a fullwidth bar can be legitimate prose
punctuation, and silent rewriting would violate the repository's format-safety
contract. The warning supplies the feedback loop; the caller decides the fix.

### 3. Schema, CLI, and documentation guidance

- The MCP `send_decision_card` schema description now states that comparison
  data belongs in `tables[]` and that fullwidth pseudo-tables emit
  `FULLWIDTH_PIPE_PSEUDO_TABLE`.
- The decision-card CLI usage and reply CLI usage both describe the expected
  ASCII GFM table contract and the warning.
- `docs/protocol.md` documents the warning, the decision-card `field` marker,
  and the table-vs-list boundaries; the skill guardrail summarizes the same
  rule for authors.
- Dry-run output is the feedback surface: warnings are shown in JSON
  `warnings[]`, non-JSON stderr, and MCP previews without blocking delivery.

## Verification

- Unit tests cover positive detection, the occurrence count, non-mutation,
  inline-code/fence/ASCII-pipe exclusions, and idempotence.
- Reply pipeline tests confirm pseudo-table input renders as Markdown with a
  warning, while a three-column ASCII GFM table renders as a native `table`
  element with zero warnings.
- Decision pipeline tests confirm `summary` and `detail_markdown` detection,
  and CLI/MCP tests confirm field-annotated warnings surface on dry-run/live
  output while the card content is unchanged; template sends emit a single
  deduplicated warning instead of one per pipeline layer.

## Takeaways

1. When a constraint is stated negatively ("no wide tables"), authors need the
   positive alternative stated just as explicitly ("use narrow ASCII GFM
   tables or `tables[]`").
2. A format warning should name the exact replacement and stay non-blocking;
   silently rewriting punctuation is worse than leaving content intact.
3. The fastest way to stop a pseudo-table is to make the real table renderer
   visible in dry-run feedback and the schema description.
