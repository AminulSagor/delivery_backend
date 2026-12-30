const { readFile, writeFile } = require('node:fs/promises');
const { createRequire } = require('node:module');
const { basename } = require('node:path');
const { Workbook } = require('exceljs');

const excelRequire = createRequire(require.resolve('exceljs'));
const SPREADSHEET_NAMESPACE = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const SHEET_NAME = 'BankList';
const HEADERS = ['Bank', 'District', 'Branch', 'Routing'];
const ROUTING_WEIGHTS = [5, 7, 1, 5, 7, 1, 5, 7];

function normalizedLabel(value) {
  return value.normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();
}

function branchIdentity({ bank, district, branch }) {
  return JSON.stringify([bank, district, branch].map(normalizedLabel));
}

function routingFields(value) {
  const routingSource = typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : null;
  // Excel number cells discard an initial zero. Only the eight-digit numeric case is recoverable here.
  const leadingZeroAdded = typeof value === 'number' && /^\d{8}$/.test(routingSource ?? '');
  const routing = leadingZeroAdded ? `0${routingSource}` : routingSource;

  if (!routing || !/^\d{9}$/.test(routing)) {
    return { routingSource, routing: null, leadingZeroAdded, checkDigitValid: null };
  }

  // Bangladesh Bank BEFTN check-digit routine, Appendix One of the operating rules.
  const sum = ROUTING_WEIGHTS.reduce((total, weight, index) => total + weight * Number(routing[index]), 0);
  const checkDigitValid = (sum + Number(routing[8])) % 10 === 0;
  return { routingSource, routing, leadingZeroAdded, checkDigitValid };
}

function groupBy(rows, keyFor) {
  const groups = new Map();
  for (const row of rows) {
    const key = keyFor(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function recordConflicts(groups, conflictType, predicate) {
  return groups.filter(predicate).map((group) => {
    for (const row of group) row.issues.push(conflictType);
    return { type: conflictType, rows: group.map((row) => row.row) };
  });
}

async function readWorkbook(input) {
  const bytes = await readFile(input);
  const workbook = new Workbook();
  try {
    await workbook.xlsx.load(bytes);
    return workbook;
  } catch (error) {
    // ExcelJS's XML readers expect unprefixed spreadsheet elements and relative table targets.
    // Adapt this valid OOXML variant in memory, so the supplied workbook remains intact.
    const zip = await excelRequire('jszip').loadAsync(bytes);
    const namespaceAttribute = `xmlns:x="${SPREADSHEET_NAMESPACE}"`;
    const workbookXml = await zip.file('xl/workbook.xml')?.async('string');
    if (!workbookXml?.includes('<x:workbook') || !workbookXml.includes(namespaceAttribute)) throw error;

    for (const entry of zip.file(/^xl\/.*\.xml$/)) {
      const xml = await entry.async('string');
      if (xml.includes(namespaceAttribute)) {
        zip.file(entry.name, xml.replace(/(<\/?)x:/g, '$1').replace(namespaceAttribute, `xmlns="${SPREADSHEET_NAMESPACE}"`));
      }
    }
    for (const entry of zip.file(/^xl\/worksheets\/_rels\/.*\.rels$/)) {
      const xml = await entry.async('string');
      zip.file(entry.name, xml.replace(/Target="\/xl\/tables\//g, 'Target="../tables/'));
    }
    const adapted = new Workbook();
    await adapted.xlsx.load(await zip.generateAsync({ type: 'nodebuffer' }));
    return adapted;
  }
}

async function analyzeWorkbook(input) {
  const workbook = await readWorkbook(input);
  const sheet = workbook.getWorksheet(SHEET_NAME);

  if (!sheet || HEADERS.some((header, index) =>
    normalizedLabel(sheet.getRow(1).getCell(index + 1).text) !== normalizedLabel(header),
  )) {
    throw new Error(`Expected the ${SHEET_NAME} worksheet with columns ${HEADERS.join(', ')} in A1:D1.`);
  }

  const rows = [];
  sheet.eachRow((row, number) => {
    if (number === 1) return;

    const values = HEADERS.map((_, index) => row.getCell(index + 1).value);
    if (values.every((value) => value == null || value === '')) return;

    const [bank, district, branch] = values.slice(0, 3).map((value) => typeof value === 'string' ? value.trim() : '');
    const routing = routingFields(values[3]);
    const issues = [];
    if (![bank, district, branch].every((name) => name && name.length <= 255)) issues.push('invalid_branch_fields');
    if (!routing.routing) issues.push('invalid_routing_format');
    if (routing.checkDigitValid === false) issues.push('invalid_routing_check_digit');
    rows.push({ row: number, bank, district, branch, ...routing, issues });
  });

  if (!rows.length) throw new Error(`No bank rows were found in ${SHEET_NAME}.`);

  const comparable = rows.filter(({ routing, issues }) => routing && !issues.includes('invalid_branch_fields'));
  const byBranch = groupBy(comparable, branchIdentity);
  const byRouting = groupBy(comparable, ({ routing }) => routing);
  const byBranchAndRouting = groupBy(comparable, (row) => JSON.stringify([branchIdentity(row), row.routing]));
  const conflicts = [
    ...recordConflicts(byRouting, 'routing_shared_by_branches', (group) => new Set(group.map(branchIdentity)).size > 1),
    ...recordConflicts(byBranch, 'branch_has_multiple_routes', (group) => new Set(group.map(({ routing }) => routing)).size > 1),
    ...recordConflicts(byBranchAndRouting, 'duplicate_row', (group) => group.length > 1),
  ];
  const issueCount = (issue) => rows.filter(({ issues }) => issues.includes(issue)).length;

  return {
    source: { file: basename(input), sheet: SHEET_NAME },
    summary: {
      rows: rows.length,
      banks: new Set(rows.map(({ bank }) => normalizedLabel(bank)).filter(Boolean)).size,
      districtLabels: new Set(rows.map(({ district }) => normalizedLabel(district)).filter(Boolean)).size,
      leadingZeroCandidates: rows.filter(({ leadingZeroAdded }) => leadingZeroAdded).length,
      leadingZeroWithValidCheckDigit: rows.filter(({ leadingZeroAdded, checkDigitValid }) => leadingZeroAdded && checkDigitValid).length,
      invalidBranchFields: issueCount('invalid_branch_fields'),
      invalidRoutingFormats: issueCount('invalid_routing_format'),
      invalidCheckDigits: issueCount('invalid_routing_check_digit'),
      routingConflictGroups: conflicts.filter(({ type }) => type === 'routing_shared_by_branches').length,
      branchConflictGroups: conflicts.filter(({ type }) => type === 'branch_has_multiple_routes').length,
      exactDuplicateGroups: conflicts.filter(({ type }) => type === 'duplicate_row').length,
      rowsFlaggedForReview: rows.filter(({ issues }) => issues.length > 0).length,
    },
    conflicts,
    rows,
  };
}

async function main(argv) {
  if (argv.length !== 2) throw new Error('Usage: npm run banks:dry-run -- <BankList.xlsx> <report.json>');
  const [input, output] = argv;
  if (!/\.json$/i.test(output)) throw new Error('The report output must end in .json.');

  const report = await analyzeWorkbook(input);
  await writeFile(output, `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx' });
  console.log(JSON.stringify(report.summary, null, 2));
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
