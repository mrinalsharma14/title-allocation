/**
 * One-off migration: put everything that exists today into a first module + cohort.
 *
 *   node backend/scripts/migrateToCohorts.js --dry-run     (shows what would change, changes nothing)
 *   node backend/scripts/migrateToCohorts.js               (does it)
 *
 * Optional environment variables:  LEGACY_MODULE_CODE (default LEGACY)   LEGACY_MODULE_NAME
 *                                  LEGACY_COHORT_NAME (default "Existing cohort")
 *
 * Safe to run more than once: only records that do not yet have a cohort are touched.
 * Take a database backup first.
 */
require('dotenv').config();
const { connectDB, getDB } = require('../config/database');
const Module = require('../models/Module');
const Cohort = require('../models/Cohort');

const DRY = process.argv.includes('--dry-run');

(async () => {
  await connectDB();
  const db = getDB();
  const log = (...a) => console.log(DRY ? '[dry-run]' : '[migrate]', ...a);

  // 1. module + cohort
  const code = (process.env.LEGACY_MODULE_CODE || 'LEGACY').toUpperCase();
  let mod = await db.collection('modules').findOne({ code });
  if (!mod && !DRY) mod = await Module.create({ code, name: process.env.LEGACY_MODULE_NAME || 'Existing data (migrated)' });
  const cohortName = process.env.LEGACY_COHORT_NAME || 'Existing cohort';
  let cohort = mod ? await db.collection('cohorts').findOne({ moduleId: mod._id, name: cohortName }) : null;
  if (!cohort && !DRY) cohort = await Cohort.create({ moduleId: mod._id, name: cohortName });
  log(`module ${code}, cohort "${cohortName}"`, cohort ? `(${cohort._id})` : '(would be created)');
  const cohortId = cohort ? cohort._id : null;

  const todo = async (label, filter, update) => {
    const n = await db.collection(label.collection).countDocuments(filter);
    log(`${label.collection}: ${n} to update (${label.what})`);
    if (!DRY && n > 0) await db.collection(label.collection).updateMany(filter, update);
  };

  // 2. data that now belongs to a cohort
  await todo({ collection: 'users', what: 'students -> cohort' }, { role: 'student', cohortId: { $exists: false } }, { $set: { cohortId } });
  await todo({ collection: 'titles', what: 'titles -> cohort' }, { cohortId: { $exists: false } }, { $set: { cohortId } });
  await todo({ collection: 'preferences', what: 'preferences -> cohort' }, { cohortId: { $exists: false } }, { $set: { cohortId } });
  await todo({ collection: 'allocations', what: 'allocations -> cohort' }, { cohortId: { $exists: false } }, { $set: { cohortId } });
  await todo({ collection: 'systemsettings', what: 'settings -> cohort' }, { cohortId: { $exists: false } }, { $set: { cohortId } });

  // first-come-first-served timestamp
  const prefs = await db.collection('preferences').find({ lastSubmittedAt: { $exists: false } }).toArray();
  log(`preferences: ${prefs.length} get lastSubmittedAt (= their original submittedAt)`);
  if (!DRY) {
    for (const p of prefs) {
      await db.collection('preferences').updateOne({ _id: p._id }, { $set: { lastSubmittedAt: p.submittedAt || p.updatedAt || new Date() } });
    }
  }

  // 3. supervisors: their single capacity becomes their capacity in the cohort
  const sups = await db.collection('users').find({ role: 'supervisor', cohorts: { $exists: false } }).toArray();
  log(`users: ${sups.length} supervisors get cohort membership with their current capacity`);
  if (!DRY && cohortId) {
    for (const s of sups) {
      await db.collection('users').updateOne({ _id: s._id }, { $set: { cohorts: [{ cohortId, capacity: s.capacity || 0 }] } });
    }
  }

  // 4. module administrators keep working: they get the migrated module
  const mAdmins = await db.collection('users').find({ role: 'moduleAdmin', moduleIds: { $exists: false } }).toArray();
  log(`users: ${mAdmins.length} module administrators get the migrated module`);
  if (!DRY && mod) {
    for (const a of mAdmins) await db.collection('users').updateOne({ _id: a._id }, { $set: { moduleIds: [mod._id] } });
  }

  // 5. report titles that the OLD algorithm allocated to more than one student
  const dupes = await db.collection('allocations').aggregate([
    { $match: { isCustomTitle: { $ne: true }, title: { $ne: 'To decide with supervisor' } } },
    { $group: { _id: '$titleId', n: { $sum: 1 }, students: { $push: '$studentName' }, title: { $first: '$title' } } },
    { $match: { n: { $gt: 1 } } }
  ]).toArray();
  if (dupes.length > 0) {
    console.warn(`\nWARNING: ${dupes.length} title(s) are allocated to more than one student (old bug):`);
    dupes.forEach((d) => console.warn(`  "${d.title}" -> ${d.students.join(', ')}`));
    console.warn('Re-run the allocation for this cohort - it replaces all allocations with a valid set.\n');
  }

  log('done. Restart the server so the unique indexes (title per cohort, second marker per dissertation) can be created.');
  process.exit(0);
})().catch((e) => {
  console.error('Migration failed:', e);
  process.exit(1);
});
