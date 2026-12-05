/**
 * Turn last academic year's data (stored in the OLD format, with no cohort) into a read-only archive
 * inside the current system.
 *
 *   node backend/scripts/archiveLastYear.js --dry-run     shows exactly what would change, changes nothing
 *   node backend/scripts/archiveLastYear.js               does it
 *
 * Settings (environment variables, defaults in brackets):
 *   ARCHIVE_MODULE_CODE   [CST3590]
 *   ARCHIVE_MODULE_NAME   name used only if the module does not exist yet
 *   ARCHIVE_COHORT_NAME   ["2025/26 September"]
 *   ARCHIVE_ACADEMIC_YEAR ["2025/26"]
 *
 * What it does
 *   - files every record that has no cohort yet (students, titles, preferences, allocations, settings)
 *     under that module + cohort, and marks the cohort "archived" (read-only, reports still download)
 *   - switches the old students' logins off; supervisors keep their accounts and are added to the
 *     archived cohort with the capacity they had, so last year's reports show "2/3" etc.
 *   - keeps last year's allocations EXACTLY as they were (including titles given to two students
 *     by the old algorithm). They are flagged isLive:false so the new "one student per title" rule
 *     and its database index only apply to live cohorts.
 *   - a student who already has a current cohort (a re-sit) keeps that cohort; the archive is added to
 *     their previousCohortIds so they still show up in last year's records.
 *
 * Safe to run twice: only records without a cohort are touched. Take a database backup first.
 */
const { ObjectId } = require('mongodb');

const DEFAULTS = {
  moduleCode: 'CST3590',
  moduleName: 'CST3590',
  cohortName: '2025/26 September',
  academicYear: '2025/26'
};

const idStr = (v) => (v ? String(v) : '');

async function archiveLastYear({ db, dry = false, log = console.log, ...opts }) {
  const cfg = { ...DEFAULTS, ...opts };
  const code = String(cfg.moduleCode).trim().toUpperCase();
  const tag = dry ? '[dry-run]' : '[archive]';
  const say = (...a) => log(tag, ...a);
  const report = { duplicates: [], resits: [], counts: {} };

  // 1. module and cohort -------------------------------------------------------------------
  let mod = await db.collection('modules').findOne({ code });
  if (!mod) {
    say(`module ${code} does not exist - ${dry ? 'would be' : 'is being'} created`);
    if (!dry) {
      const doc = { code, name: cfg.moduleName, createdAt: new Date(), updatedAt: new Date() };
      doc._id = (await db.collection('modules').insertOne(doc)).insertedId;
      mod = doc;
    }
  }
  let cohort = mod ? await db.collection('cohorts').findOne({ moduleId: mod._id, name: cfg.cohortName }) : null;
  if (!cohort) {
    say(`cohort "${cfg.cohortName}" ${dry ? 'would be' : 'is being'} created in module ${code}`);
    if (!dry) {
      const doc = { moduleId: mod._id, name: cfg.cohortName, academicYear: cfg.academicYear, status: 'archived', createdAt: new Date(), updatedAt: new Date() };
      doc._id = (await db.collection('cohorts').insertOne(doc)).insertedId;
      cohort = doc;
    }
  } else {
    say(`using existing cohort "${cfg.cohortName}" (${cohort.status || 'active'})`);
  }
  const cohortId = cohort ? cohort._id : null;
  report.cohortId = cohortId;

  // 2. what is there without a cohort ---------------------------------------------------------
  const orphan = { cohortId: { $exists: false } };
  const [students, titles, prefs, allocs, settings] = await Promise.all([
    db.collection('users').find({ role: 'student', ...orphan }).toArray(),
    db.collection('titles').find(orphan).toArray(),
    db.collection('preferences').find(orphan).toArray(),
    db.collection('allocations').find(orphan).toArray(),
    db.collection('systemsettings').find(orphan).toArray()
  ]);
  report.counts = { students: students.length, titles: titles.length, preferences: prefs.length, allocations: allocs.length, settings: settings.length };
  say(`found without a cohort: ${students.length} students, ${titles.length} titles, ${prefs.length} preferences, ${allocs.length} allocations, ${settings.length} settings rows`);

  // 3. duplicate titles in last year's allocation (kept as the record) -----------------------
  const byTitle = new Map();
  allocs.forEach((a) => {
    if (a.isCustomTitle || a.isPlaceholderTitle || !a.titleId) return;
    const k = idStr(a.titleId);
    if (!byTitle.has(k)) byTitle.set(k, []);
    byTitle.get(k).push(a);
  });
  byTitle.forEach((list) => {
    if (list.length > 1) report.duplicates.push({ title: list[0].title, students: list.map((a) => a.studentName || a.studentUsername) });
  });
  if (report.duplicates.length) {
    say(`${report.duplicates.length} title(s) were given to more than one student (old algorithm). They are kept exactly as recorded:`);
    report.duplicates.forEach((d) => say(`   "${d.title}" -> ${d.students.join(', ')}`));
  }

  // 4. students that already belong to another (current) cohort: re-sits ---------------------
  const studentIds = new Set([...allocs.map((a) => idStr(a.studentId)), ...prefs.map((p) => idStr(p.studentId))]);
  const orphanStudentIds = new Set(students.map((s) => idStr(s._id)));
  for (const sid of studentIds) {
    if (!sid || orphanStudentIds.has(sid)) continue;
    const u = await db.collection('users').findOne({ _id: new ObjectId(sid) });
    if (u && u.role === 'student') report.resits.push(u);
  }
  if (report.resits.length) {
    say(`${report.resits.length} student(s) from last year are already in a current cohort (re-sit). They keep their current cohort and login:`);
    report.resits.forEach((u) => say(`   ${u.username} (${u.name})`));
  }

  // 5. supervisors to add to the archive -------------------------------------------------
  const load = new Map(); // supervisorId -> number of allocations
  allocs.forEach((a) => { if (a.supervisorId) load.set(idStr(a.supervisorId), (load.get(idStr(a.supervisorId)) || 0) + 1); });
  const supIds = new Set([...load.keys(), ...titles.map((t) => idStr(t.supervisorId)).filter(Boolean)]);
  say(`${supIds.size} supervisor(s) took part last year and are added to the archived cohort`);

  if (dry) { say('nothing was changed.'); return report; }

  // 6. do it -----------------------------------------------------------------------------
  const setCohort = { cohortId };
  await db.collection('users').updateMany({ role: 'student', ...orphan }, { $set: { cohortId, disabled: true, updatedAt: new Date() } });
  await db.collection('titles').updateMany(orphan, { $set: setCohort });
  for (const p of prefs) {
    await db.collection('preferences').updateOne({ _id: p._id }, {
      $set: { cohortId, lastSubmittedAt: p.lastSubmittedAt || p.submittedAt || p.updatedAt || new Date() }
    });
  }
  await db.collection('allocations').updateMany(orphan, { $set: { cohortId, isLive: false, isHistorical: true } });
  await db.collection('systemsettings').updateMany(orphan, { $set: setCohort });

  for (const u of report.resits) {
    await db.collection('users').updateOne({ _id: u._id }, { $addToSet: { previousCohortIds: cohortId } });
  }

  for (const sid of supIds) {
    const sup = await db.collection('users').findOne({ _id: new ObjectId(sid) });
    if (!sup || sup.role !== 'supervisor') continue;
    const already = (sup.cohorts || []).some((c) => idStr(c.cohortId) === idStr(cohortId));
    if (already) continue;
    const capacity = Math.max(parseInt(sup.capacity) || 0, load.get(sid) || 0);
    await db.collection('users').updateOne({ _id: sup._id }, { $push: { cohorts: { cohortId, capacity } }, $set: { updatedAt: new Date() } });
  }

  // module administrators of other modules are untouched; ones with no module yet get this one
  const noModule = await db.collection('users').find({ role: 'moduleAdmin', moduleIds: { $exists: false } }).toArray();
  for (const a of noModule) await db.collection('users').updateOne({ _id: a._id }, { $set: { moduleIds: [mod._id] } });
  if (noModule.length) say(`${noModule.length} module administrator(s) without a module were given ${code}`);

  await db.collection('cohorts').updateOne({ _id: cohortId }, { $set: { status: 'archived', updatedAt: new Date() } });
  // the old students' logins stay off for as long as the cohort is archived
  await db.collection('users').updateMany({ role: 'student', cohortId, disabled: { $ne: true } }, { $set: { disabled: true } });

  say(`done. "${cfg.cohortName}" in ${code} is archived: viewable by the system administrator and the module administrator, reports downloadable, nothing editable.`);
  say('Next: restart the server (so the new indexes are created), then run importSecondMarkers.js with last year\'s Excel report.');
  return report;
}

module.exports = { archiveLastYear };

if (require.main === module) {
  require('dotenv').config();
  const { connectDB, getDB } = require('../config/database');
  const env = process.env;
  (async () => {
    await connectDB();
    await archiveLastYear({
      db: getDB(),
      dry: process.argv.includes('--dry-run'),
      moduleCode: env.ARCHIVE_MODULE_CODE || DEFAULTS.moduleCode,
      moduleName: env.ARCHIVE_MODULE_NAME || DEFAULTS.moduleName,
      cohortName: env.ARCHIVE_COHORT_NAME || DEFAULTS.cohortName,
      academicYear: env.ARCHIVE_ACADEMIC_YEAR || DEFAULTS.academicYear
    });
    process.exit(0);
  })().catch((e) => { console.error('Archive failed:', e); process.exit(1); });
}
