/**
 * Shared zero-dependency release-notes structural validator.
 * Used by both scripts/release-gate/checks/release-docs.mjs and
 * scripts/version-consistency-guard.mjs so version contracts have a single
 * source of truth.
 */

export const PENDING_MARKER = '<!-- W4-T12:PENDING -->';

const RELEASE_NOTES_HEADINGS_V100 = Object.freeze([
  '## Release summary',
  '## C1–C10 evidence matrix',
  '## Dual-TZ test results',
  '## Tarball manifest',
  '## Upgrade notes from v0.9.2',
  '## Verification',
]);

const RELEASE_NOTES_HEADINGS_V110 = Object.freeze([
  '## Release summary',
  '## Evidence matrix',
  '## Dual-TZ test results',
  '## Tarball manifest',
  '## Upgrade notes from v1.0.0',
  '## Verification',
]);

// Historical released versions retain their exact provenance and matrix
// contracts. Any other semver version uses the generic structural invariants.
const HISTORICAL_RELEASE_CONTRACTS = Object.freeze({
  '1.0.0': Object.freeze({
    kind: '1.0.0',
    notesHeadings: RELEASE_NOTES_HEADINGS_V100,
    matrixHeading: '## C1–C10 evidence matrix',
    upgradeHeading: '## Upgrade notes from v0.9.2',
    provenanceChecks: Object.freeze([
      ['Base commit 478f2139', /Base commit:[^\n]*478f21394078b4e7cf856a59b7ea1777e9f811ef/],
      ['v0.9.2', /v0\.9\.2/],
      ['v0.9.2 tag ec6efb7c', /ec6efb7c19337e9bda2bcb8fb23c2fd8e43ccead/],
      ['contract baseline 2453be2e', /2453be2e38435d1611daec7ff0c84590404a71ae/],
    ]),
    matrix: Object.freeze({ kind: 'C1-C10', count: 10 }),
  }),
  '1.1.0': Object.freeze({
    kind: '1.1.0',
    notesHeadings: RELEASE_NOTES_HEADINGS_V110,
    matrixHeading: '## Evidence matrix',
    upgradeHeading: '## Upgrade notes from v1.0.0',
    provenanceChecks: Object.freeze([
      ['Base commit ca42b10c', /Base commit:[^\n]*ca42b10c2477cd6148187adc920639ce1b512915/],
      ['v1.0.0', /v1\.0\.0/],
      ['PR #54 base', /PR #54/],
    ]),
    matrix: Object.freeze({ kind: 'V11-T1..T6', count: 6 }),
  }),
});

const GENERIC_HEADING_SPECS = Object.freeze([
  { label: '## Release summary', match: (line) => line === '## Release summary' },
  { label: '## Evidence matrix', match: (line) => /^##\s+.*evidence matrix\b/i.test(line), role: 'matrix' },
  { label: '## Dual-TZ test results', match: (line) => line === '## Dual-TZ test results' },
  { label: '## Tarball manifest', match: (line) => line === '## Tarball manifest' },
  {
    label: '## Upgrade notes',
    match: (line) => /^##\s+Upgrade notes(?:\s+from\s+v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)?\s*$/.test(line),
    role: 'upgrade',
  },
  { label: '## Verification', match: (line) => line === '## Verification' },
]);

const ISO_RELEASE_DATE_RE = /^Release date:\s*\d{4}-\d{2}-\d{2}\s*$/m;
const GENERIC_BASE_COMMIT_RE = /Base commit:[^\n]*\b[0-9a-f]{40}\b/i;
const VALID_STATUS_RE = /^(PASS|SKIP|MANUAL_PENDING|PENDING)$/;

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function headingIndex(text, heading) {
  return text.split(/\r?\n/).findIndex((line) => line.trim() === heading);
}

export function sectionBetween(text, heading) {
  if (!heading) return null;
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === heading);
  if (start === -1) return null;
  const body = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('## ')) break;
    body.push(lines[index]);
  }
  return body.join('\n');
}

export function getReleaseNotesContract(version) {
  return HISTORICAL_RELEASE_CONTRACTS[version] ?? null;
}

export function validateReleaseNotesHeaderAndSections(notesText, version) {
  const text = typeof notesText === 'string' ? notesText : '';
  const lines = text.split(/\r?\n/);
  const escapedVersion = escapeRegExp(version);
  const titleRe = new RegExp(`^#\\s+.*v${escapedVersion}(?:\\s|$)`);
  const titleOk = lines.some((line) => titleRe.test(line.trim()));
  const dateOk = ISO_RELEASE_DATE_RE.test(text);

  const historical = getReleaseNotesContract(version);
  const provenanceChecks = historical
    ? historical.provenanceChecks
    : [['Base commit 40-char SHA', GENERIC_BASE_COMMIT_RE]];

  const missingProvenance = [];
  for (const [label, pattern] of provenanceChecks) {
    if (!pattern.test(text)) missingProvenance.push(label);
  }
  const provenanceOk = missingProvenance.length === 0;

  let missingHeadings = [];
  let orderOk = false;
  let matchedHeadings = [];
  let matrixHeading = null;
  let upgradeHeading = null;

  if (historical) {
    const indices = historical.notesHeadings.map((heading) => headingIndex(text, heading));
    missingHeadings = historical.notesHeadings.filter((_, idx) => indices[idx] === -1);
    orderOk =
      missingHeadings.length === 0 && indices.every((lineIndex, idx) => idx === 0 || lineIndex > indices[idx - 1]);
    matchedHeadings = [...historical.notesHeadings];
    matrixHeading = historical.matrixHeading;
    upgradeHeading = historical.upgradeHeading;
  } else {
    const trimmedLines = lines.map((line) => line.trim());
    const indices = [];
    for (const spec of GENERIC_HEADING_SPECS) {
      const idx = trimmedLines.findIndex((line) => spec.match(line));
      if (idx === -1) {
        missingHeadings.push(spec.label);
      } else {
        const matched = trimmedLines[idx];
        matchedHeadings.push(matched);
        indices.push(idx);
        if (spec.role === 'matrix') matrixHeading = matched;
        if (spec.role === 'upgrade') upgradeHeading = matched;
      }
    }
    orderOk =
      missingHeadings.length === 0 && indices.every((lineIndex, idx) => idx === 0 || lineIndex > indices[idx - 1]);
  }

  return {
    contractKind: historical ? historical.kind : 'generic',
    titleOk,
    dateOk,
    provenanceOk,
    missingProvenance,
    missingHeadings,
    orderOk,
    matchedHeadings,
    matrixHeading,
    upgradeHeading,
  };
}

function parseTableCells(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  const inner = trimmed.slice(1, -1);
  return inner.split('|').map((cell) => cell.trim());
}

function isSeparatorRow(cells) {
  return Array.isArray(cells) && cells.length >= 2 && cells.every((cell) => /^:?-{3,}:?$/.test(cell));
}

/**
 * @param {string} id
 * @param {string} cell
 * @param {{ final?: boolean, allowNonPassInFinal?: boolean }} [options]
 */
function validateStatusCell(id, cell, { final, allowNonPassInFinal = false } = {}) {
  const trimmed = (cell ?? '').trim();
  if (trimmed.includes('W4-T12:PENDING')) {
    if (final) return { ok: false, detail: `row ${id} still pending` };
    return { ok: true };
  }
  const raw = trimmed.replace(/<!--.*?-->/g, '').trim();
  if (raw === '') return { ok: false, detail: `row ${id} has empty status` };
  if (!VALID_STATUS_RE.test(raw)) return { ok: false, detail: `row ${id} has invalid status ${raw}` };
  if (final) {
    if (allowNonPassInFinal) {
      if (!['PASS', 'MANUAL_PENDING', 'PENDING'].includes(raw)) {
        return { ok: false, detail: `row ${id} is ${raw}` };
      }
    } else if (raw !== 'PASS') {
      return { ok: false, detail: `row ${id} is ${raw}, expected PASS` };
    }
  }
  return { ok: true };
}

export function validateReleaseNotesEvidenceMatrix(notesText, version, { final = false, matrixHeading = null } = {}) {
  const text = typeof notesText === 'string' ? notesText : '';
  const notesLines = text.split(/\r?\n/);
  const historical = getReleaseNotesContract(version);

  if (historical?.matrix?.kind === 'C1-C10') {
    const rows = new Map();
    for (const line of notesLines) {
      const match = /^\|\s*(C(?:10|[1-9]))\s*\|([^|]*)\|([^|]*)\|/.exec(line);
      if (match) rows.set(match[1], match[3].trim());
    }
    if (rows.size !== 10) return { ok: false, detail: `found ${rows.size}/10 matrix rows` };
    for (const id of ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9', 'C10']) {
      const check = validateStatusCell(id, rows.get(id), {
        final,
        allowNonPassInFinal: id === 'C9',
      });
      if (!check.ok) return check;
    }
    return { ok: true, detail: '10 matrix rows C1-C10 with statuses' };
  }

  if (historical?.matrix?.kind === 'V11-T1..T6') {
    const rows = new Map();
    for (const line of notesLines) {
      const match = /^\|\s*(V11-T[1-6])\s*\|([^|]*)\|([^|]*)\|/.exec(line);
      if (match) rows.set(match[1], match[3].trim());
    }
    if (rows.size !== 6) return { ok: false, detail: `found ${rows.size}/6 matrix rows` };
    for (const id of ['V11-T1', 'V11-T2', 'V11-T3', 'V11-T4', 'V11-T5', 'V11-T6']) {
      const check = validateStatusCell(id, rows.get(id), { final });
      if (!check.ok) return check;
    }
    return { ok: true, detail: '6 matrix rows V11-T1..V11-T6 with statuses' };
  }

  // Generic evidence matrix validation for any other semver version.
  const heading =
    matrixHeading ??
    notesLines.map((line) => line.trim()).find((line) => /^##\s+.*evidence matrix\b/i.test(line)) ??
    null;
  const section = sectionBetween(text, heading);
  if (section === null) {
    return { ok: false, detail: 'evidence matrix section missing' };
  }

  const sectionLines = section.split(/\r?\n/);
  let headerCells = null;
  let dataStart = -1;
  for (let index = 0; index < sectionLines.length - 1; index += 1) {
    const candidateHeader = parseTableCells(sectionLines[index]);
    const candidateSep = parseTableCells(sectionLines[index + 1]);
    if (candidateHeader && isSeparatorRow(candidateSep)) {
      headerCells = candidateHeader;
      dataStart = index + 2;
      break;
    }
  }
  if (!headerCells || dataStart === -1) {
    return { ok: false, detail: 'evidence matrix markdown table missing' };
  }

  let statusIndex = headerCells.findIndex((cell) => /^status$/i.test(cell));
  if (statusIndex === -1) {
    if (headerCells.length >= 3) statusIndex = 2;
    else return { ok: false, detail: 'evidence matrix table missing Status column' };
  }

  const rows = [];
  for (let index = dataStart; index < sectionLines.length; index += 1) {
    const cells = parseTableCells(sectionLines[index]);
    if (!cells) {
      if (rows.length > 0) break;
      continue;
    }
    rows.push(cells);
  }
  if (rows.length === 0) {
    return { ok: false, detail: 'evidence matrix table has no data rows' };
  }

  for (let idx = 0; idx < rows.length; idx += 1) {
    const cells = rows[idx];
    const id = (cells[0] ?? '').trim();
    if (!id) return { ok: false, detail: `evidence matrix row ${idx + 1} has empty id` };
    const check = validateStatusCell(id, cells[statusIndex], { final });
    if (!check.ok) return check;
  }

  return { ok: true, detail: `${rows.length} matrix row(s) with valid statuses` };
}
