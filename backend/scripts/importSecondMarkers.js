/**
 * Load last year's second-marker allocation from the Excel report ("VIVA Plan" sheet) into the
 * archived cohort, so the archive is complete and its report can be downloaded again.
 *
 *   node backend/scripts/importSecondMarkers.js "<path to last year's .xlsx>" --dry-run
 *   node backend/scripts/importSecondMarkers.js "<path to last year's .xlsx>"
 *
 * Uses the same ARCHIVE_MODULE_CODE / ARCHIVE_COHORT_NAME settings as archiveLastYear.js.
 *
 * Rows are stored exactly as in the Excel (names as written) and flagged isHistorical, so they are
 * shown and exported as they were and are never re-validated against today's rules.
 * Run archiveLastYear.js first (the students and allocations must exist in the archived cohort).
 */
const XLSX = require('xlsx');

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
const pick = (row, ...names) => {
  for (const k of Object.keys(row)) {
    if (names.includes(norm(k))) return String(row[k] === undefined || row[k] === null ? '' : row[k]).trim();
  }
  return '';
};

async function importSecondMarkers({ db, file, moduleCode = 'CST3590', cohortName = '2025/26 September', dry = false, log = console.log, sheetName = 'VIVA Plan' }) {
  const tag = dry ? '[dry-run]' : '[import]';
  const say = (...a) => log(tag, ...a);
  const report = { read: 0, matched: 0, unmatched: [], secondMarkerAccountMissing: [], skipped: 0 };

  const mod = await db.collection('modules').findOne({ code: String(moduleCode).toUpperCase() });
  const cohort = mod ? await db.collection('cohorts').findOne({ moduleId: mod._id, name: cohortName }) : null;
  if (!cohort) throw new Error(`Cohort "${cohortName}" in module ${moduleCode} not found. Run archiveLastYear.js first.`);

  const wb = XLSX.readFile(file);
  const name = wb.SheetNames.find((n) => norm(n) === norm(sheetName)) || wb.SheetNames.find((n) => norm(n).includes('viva'));
  if (!name) throw new Error(`No "${sheetName}" sheet in the file. Sheets found: ${wb.SheetNames.join(', ')}`);
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { defval: '' });
  say(`sheet "${name}": ${rows.length} rows`);

  const allocations = await db.collection('allocations').find({ cohortId: cohort._id }).toArray();
  const byUsername = new Map(allocations.map((a) => [norm(a.studentUsername), a]));
  const byName = new Map(allocations.map((a) => [norm(a.studentName), a]));
  const supervisors = await db.collection('users').find({ role: 'supervisor' }).toArray();
  const supByName = new Map(supervisors.map((s) => [norm(s.name), s]));

  const docs = [];
  const seenStudents = new Set();
  const generatedAt = new Date();
  for (const row of rows) {
    const sid = pick(row, 'student id', 'studentid', 'username');
    const second = pick(row, '2nd marker', 'second marker', '2nd marker name');
    const first = pick(row, 'student first name');
    const last = pick(row, 'student last name');
    // summary / statistics / placeholder rows of the report have no real student id or marker
    if (!sid || !second || /statistics|summary|^no second marker/i.test(sid)) { report.skipped++; continue; }
    report.read++;

    const a = byUsername.get(norm(sid)) || byName.get(norm(`${first} ${last}`));
    if (!a) { report.unmatched.push(sid); continue; }
    if (seenStudents.has(String(a.studentId))) { report.skipped++; continue; }
    seenStudents.add(String(a.studentId));

    const secondUser = supByName.get(norm(second));
    if (!secondUser) report.secondMarkerAccountMissing.push(second);
    report.matched++;
    docs.push({
      cohortId: cohort._id,
      studentId: a.studentId,
      studentUsername: a.studentUsername,
      studentName: a.studentName,
      title: a.title,
      supervisorId: a.supervisorId || null,
      supervisorName: pick(row, 'supervisor', 'supervisor name') || a.supervisorName || '',
      secondMarkerId: secondUser ? secondUser._id : null,
      secondMarkerName: second,
      isHistorical: true,
      imported: true,
      generatedAt,
      generatedBy: null,
      seed: 0
    });
  }

  say(`${report.matched} second-marker rows matched to last year's students`);
  if (report.unmatched.length) say(`NOT matched to any allocation (${report.unmatched.length}): ${report.unmatched.join(', ')}`);
  const missing = [...new Set(report.secondMarkerAccountMissing)];
  if (missing.length) say(`second marker names with no supervisor account (kept as names): ${missing.join(', ')}`);
  const noRow = allocations.filter((a) => !seenStudents.has(String(a.studentId)) && a.supervisorId);
  if (noRow.length) say(`${noRow.length} supervised student(s) have no second marker in the file: ${noRow.map((a) => a.studentUsername).join(', ')}`);
  report.withoutSecondMarker = noRow.map((a) => a.studentUsername);

  if (dry) { say('nothing was changed.'); return report; }
  await db.collection('secondmarkers').deleteMany({ cohortId: cohort._id });
  if (docs.length) await db.collection('secondmarkers').insertMany(docs);
  say(`stored ${docs.length} rows in cohort "${cohortName}".`);
  return report;
}

module.exports = { importSecondMarkers };

if (require.main === module) {
  require('dotenv').config();
  const { connectDB, getDB } = require('../config/database');
  const file = process.argv.slice(2).find((a) => !a.startsWith('--'));
  if (!file) { console.error('Usage: node backend/scripts/importSecondMarkers.js "<last year\'s report.xlsx>" [--dry-run]'); process.exit(1); }
  (async () => {
    await connectDB();
    await importSecondMarkers({
      db: getDB(), file, dry: process.argv.includes('--dry-run'),
      moduleCode: process.env.ARCHIVE_MODULE_CODE || 'CST3590',
      cohortName: process.env.ARCHIVE_COHORT_NAME || '2025/26 September'
    });
    process.exit(0);
  })().catch((e) => { console.error('Import failed:', e.message); process.exit(1); });
}
