'use strict';
/**
 * Last year's data (old format, no cohorts) -> read-only archive inside the current system.
 */
process.env.JWT_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ObjectId } = require('mongodb');
const XLSX = require('xlsx');

const { setDB } = require('../config/database');
const { FakeDb } = require('./fakeDb');
const db = new FakeDb();
setDB(db);
const app = require('../server');
const { archiveLastYear } = require('../scripts/archiveLastYear');
const { importSecondMarkers } = require('../scripts/importSecondMarkers');
const Preference = require('../models/Preference');

const HASH = bcrypt.hashSync('password123', 4);
const ids = {}, tokens = {};
const quiet = () => {};
let mod, otherMod, current, archiveId;

async function seed(username, role, extra = {}) {
  const doc = { _id: new ObjectId(), username, password: HASH, role, name: username.toUpperCase(), email: `${username}@x.ac.uk`, capacity: 0, createdAt: new Date(), ...extra };
  await db.collection('users').insertOne(doc);
  ids[username] = doc._id;
  return doc;
}
const login = async (u, expect = 200) => {
  const r = await request(app).post('/api/auth/login').send({ username: u, password: 'password123' });
  assert.equal(r.status, expect, `${u}: ${JSON.stringify(r.body)}`);
  if (r.body.token) tokens[u] = r.body.token;
  return r;
};
const call = (m, url, u, cohort) => {
  const r = request(app)[m](url).set('Authorization', 'Bearer ' + tokens[u]);
  return cohort ? r.set('X-Cohort-Id', String(cohort)) : r;
};

test('setup: current system + last year\'s data in the OLD format', async () => {
  mod = (await db.collection('modules').insertOne({ code: 'CST3590', name: 'Project', createdAt: new Date() })).insertedId;
  otherMod = (await db.collection('modules').insertOne({ code: 'OTHER', name: 'Other', createdAt: new Date() })).insertedId;
  current = (await db.collection('cohorts').insertOne({ moduleId: mod, name: '2026/27 September', academicYear: '2026/27', status: 'active', createdAt: new Date() })).insertedId;

  await seed('admin', 'admin');
  await seed('mod1', 'moduleAdmin', { moduleIds: [mod] });
  await seed('mod2', 'moduleAdmin', { moduleIds: [otherMod] });
  // supervisors already live in the current cohort; sup1 also has the old single capacity field
  await seed('sup1', 'supervisor', { name: 'Dr One', capacity: 3, cohorts: [{ cohortId: current, capacity: 5 }] });
  await seed('sup2', 'supervisor', { name: 'Dr Two', cohorts: [{ cohortId: current, capacity: 5 }] });
  await seed('sup3', 'supervisor', { name: 'Dr Three', capacity: 2 }); // only taught last year (old format, no cohorts)
  // old students: no cohortId at all. r1 is a re-sit: already in the current cohort
  for (const u of ['old1', 'old2', 'old3', 'old4']) await seed(u, 'student');
  await seed('resit1', 'student', { cohortId: current });
  await seed('new1', 'student', { cohortId: current });

  const T = {};
  for (const [k, sup] of [['t1', 'sup1'], ['t2', 'sup2'], ['t3', 'sup3'], ['t4', 'sup1']]) {
    T[k] = (await db.collection('titles').insertOne({ title: 'Title ' + k, supervisorId: ids[sup], supervisorName: sup, status: 'approved' })).insertedId;
  }
  const al = (u, sup, k, extra = {}) => ({
    studentId: ids[u], studentUsername: u, studentName: u.toUpperCase(), titleId: T[k], title: 'Title ' + k,
    supervisorId: ids[sup], supervisorName: sup === 'sup1' ? 'Dr One' : sup === 'sup2' ? 'Dr Two' : 'Dr Three', allocatedAt: new Date('2026-01-10'), ...extra
  });
  // the old bug: title t1 given to BOTH o1 and o2
  await db.collection('allocations').insertMany([
    al('old1', 'sup1', 't1'), al('old2', 'sup1', 't1'), al('old3', 'sup2', 't2'), al('old4', 'sup3', 't3'), al('resit1', 'sup2', 't4')
  ]);
  await db.collection('preferences').insertMany([
    { studentId: ids.old1, preferences: [], submittedAt: new Date('2025-12-01') },
    { studentId: ids.resit1, preferences: [], submittedAt: new Date('2025-12-02') }
  ]);
  await db.collection('systemsettings').insertOne({ allocationPublished: true });
});

test('dry run shows the plan and changes nothing', async () => {
  const lines = [];
  const rep = await archiveLastYear({ db, dry: true, log: (...a) => lines.push(a.join(' ')) });
  assert.equal(rep.counts.students, 4);
  assert.equal(rep.counts.allocations, 5);
  assert.equal(rep.duplicates.length, 1);
  assert.equal(rep.resits.length, 1);
  assert.ok(lines.some((l) => l.includes('Title t1') && l.includes('OLD1') && l.includes('OLD2')));
  assert.equal(await db.collection('cohorts').countDocuments({ name: '2025/26 September' }), 0);
  assert.equal(await db.collection('allocations').countDocuments({ cohortId: { $exists: true } }), 0);
});

test('archive: everything filed under CST3590 / "2025/26 September", archived, duplicates kept', async () => {
  const rep = await archiveLastYear({ db, log: quiet });
  archiveId = rep.cohortId;
  const cohort = await db.collection('cohorts').findOne({ _id: archiveId });
  assert.equal(cohort.status, 'archived');
  assert.equal(String(cohort.moduleId), String(mod));

  const allocs = await db.collection('allocations').find({ cohortId: archiveId }).toArray();
  assert.equal(allocs.length, 5);
  assert.ok(allocs.every((a) => a.isLive === false && a.isHistorical === true));
  assert.equal(allocs.filter((a) => a.title === 'Title t1').length, 2, 'last year\'s duplicate is kept as the record');
  assert.equal(await db.collection('titles').countDocuments({ cohortId: archiveId }), 4);
  assert.equal(await db.collection('systemsettings').countDocuments({ cohortId: archiveId }), 1);
  const pref = await db.collection('preferences').findOne({ studentId: ids.old1 });
  assert.equal(String(pref.cohortId), String(archiveId));
  assert.ok(pref.lastSubmittedAt);

  // old students: in the archive and switched off
  for (const u of ['old1', 'old2', 'old3', 'old4']) {
    const doc = await db.collection('users').findOne({ _id: ids[u] });
    assert.equal(String(doc.cohortId), String(archiveId));
    assert.equal(doc.disabled, true);
  }
  // re-sit student keeps the current cohort and a working login, archive is a "previous cohort"
  const r1 = await db.collection('users').findOne({ _id: ids.resit1 });
  assert.equal(String(r1.cohortId), String(current));
  assert.ok(!r1.disabled);
  assert.ok((r1.previousCohortIds || []).some((c) => String(c) === String(archiveId)));

  // supervisors: added to the archive with last year's capacity; still active
  const s1 = await db.collection('users').findOne({ _id: ids.sup1 });
  assert.equal(s1.cohorts.length, 2);
  assert.equal(s1.cohorts.find((c) => String(c.cohortId) === String(archiveId)).capacity, 3);
  const s3 = await db.collection('users').findOne({ _id: ids.sup3 });
  assert.equal(s3.cohorts[0].capacity, 2);
  assert.ok(!s1.disabled);
});

test('running the archive again changes nothing', async () => {
  const before = await db.collection('allocations').countDocuments({ cohortId: archiveId });
  const rep = await archiveLastYear({ db, log: quiet });
  assert.equal(rep.counts.allocations, 0);
  assert.equal(await db.collection('allocations').countDocuments({ cohortId: archiveId }), before);
  const s1 = await db.collection('users').findOne({ _id: ids.sup1 });
  assert.equal(s1.cohorts.length, 2);
});

test('the live indexes accept last year\'s duplicates', async () => {
  await db.collection('allocations').createIndex({ cohortId: 1, titleId: 1 }, { unique: true, partialFilterExpression: { isLive: true } });
  await db.collection('allocations').createIndex({ cohortId: 1, studentId: 1 }, { unique: true });
  // a LIVE duplicate is still refused
  const base = { cohortId: current, titleId: new ObjectId(), isLive: true };
  await db.collection('allocations').insertOne({ ...base, studentId: new ObjectId() });
  await assert.rejects(db.collection('allocations').insertOne({ ...base, studentId: new ObjectId() }), /E11000/);
});

test('logins: old students are refused, supervisors and admins work', async () => {
  for (const u of ['admin', 'mod1', 'mod2', 'sup1', 'resit1']) await login(u);
  const r = await login('old1', 403);
  assert.match(r.body.message, /no longer active/);
});

test('system admin and the module admin of CST3590 can view the archive; other modules cannot', async () => {
  for (const u of ['admin', 'mod1']) {
    const r = await call('get', '/api/allocations', u, archiveId);
    assert.equal(r.status, 200, u);
    assert.equal(r.body.length, 5);
    const list = await call('get', '/api/cohorts', u);
    assert.ok(list.body.some((c) => String(c._id) === String(archiveId) && c.status === 'archived'));
    const users = await call('get', '/api/users', u, archiveId);
    assert.ok(['old1', 'old2', 'old3', 'old4', 'resit1'].every((x) => users.body.some((y) => y.username === x)), 'old students listed (incl. the re-sit)');
  }
  assert.equal((await call('get', '/api/allocations', 'mod2', archiveId)).status, 403);
});

test('the archive is read-only', async () => {
  for (const u of ['admin', 'mod1']) {
    const writes = [
      ['post', '/api/allocations/run', {}],
      ['post', '/api/allocations/publish', {}],
      ['post', '/api/allocations/unpublish', {}],
      ['post', '/api/second-markers/assign', {}],
      ['post', '/api/second-markers/regenerate', {}],
      ['post', '/api/titles', { title: 'x', description: 'y' }],
      ['post', '/api/system-settings/preference-deadline', { deadline: new Date().toISOString() }],
      ['post', '/api/users', { username: 'zz1', password: 'password123', role: 'student', name: 'Z' }]
    ];
    for (const [m, url, body] of writes) {
      const r = await call(m, url, u, archiveId).send(body);
      assert.equal(r.status, 400, `${u} ${m} ${url}: ${r.status} ${JSON.stringify(r.body)}`);
      assert.match(r.body.message, /archived/);
    }
  }
  // editing / deleting an old title (route without a cohort header) is refused too
  const t = await db.collection('titles').findOne({ cohortId: archiveId });
  let r = await call('put', '/api/titles/' + t._id, 'admin').send({ title: 'Changed', description: 'd' });
  assert.equal(r.status, 400);
  r = await call('delete', '/api/titles/' + t._id, 'admin');
  assert.equal(r.status, 400);
  assert.equal((await db.collection('titles').findOne({ _id: t._id })).title, t.title);
});

test('second markers: import from the old Excel, then the report downloads', async () => {
  const wb = XLSX.utils.book_new();
  const rows = [
    { 'Student ID': 'SECOND MARKER STATISTICS', 'Student First Name': '=== SUMMARY ===', 'Student Last Name': '', 'Student Email': '', 'Allocated Title': '', 'Supervisor': '', '2nd Marker': '' },
    { 'Student ID': 'old1', 'Student First Name': 'O1', 'Student Last Name': '', 'Student Email': 'o1@x.ac.uk', 'Allocated Title': 'Title t1', 'Supervisor': 'Dr One', '2nd Marker': 'Dr Two' },
    { 'Student ID': 'old2', 'Student First Name': 'O2', 'Student Last Name': '', 'Student Email': '', 'Allocated Title': 'Title t1', 'Supervisor': 'Dr One', '2nd Marker': 'Dr Three' },
    { 'Student ID': 'old3', 'Student First Name': 'O3', 'Student Last Name': '', 'Student Email': '', 'Allocated Title': 'Title t2', 'Supervisor': 'Dr Two', '2nd Marker': 'Dr One' },
    { 'Student ID': 'old4', 'Student First Name': 'O4', 'Student Last Name': '', 'Student Email': '', 'Allocated Title': 'Title t3', 'Supervisor': 'Dr Three', '2nd Marker': 'Dr Gone' },
    { 'Student ID': 'ghost', 'Student First Name': 'Ghost', 'Student Last Name': '', 'Student Email': '', 'Allocated Title': 'x', 'Supervisor': 'Dr One', '2nd Marker': 'Dr Two' }
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(rows), 'VIVA Plan');
  const file = path.join(os.tmpdir(), 'lastyear-' + Date.now() + '.xlsx');
  XLSX.writeFile(wb, file);

  const dry = await importSecondMarkers({ db, file, dry: true, log: quiet });
  assert.equal(dry.matched, 4);
  assert.deepEqual(dry.unmatched, ['ghost']);
  assert.equal(await db.collection('secondmarkers').countDocuments({}), 0);

  const rep = await importSecondMarkers({ db, file, log: quiet });
  assert.equal(rep.matched, 4);
  assert.deepEqual(rep.secondMarkerAccountMissing, ['Dr Gone']);
  fs.unlinkSync(file);

  const st = await call('get', '/api/second-markers/status', 'mod1', archiveId);
  assert.equal(st.body.exists, true);
  assert.equal(st.body.isValid, true);
  assert.equal(st.body.imported, true);
  const asg = await call('get', '/api/second-markers/assignments', 'admin', archiveId);
  assert.equal(asg.status, 200);

  // the report still downloads for an archived cohort and carries the recorded second markers
  for (const u of ['admin', 'mod1']) {
    const res = await call('get', '/api/reports/excel', u, archiveId).buffer(true).parse((r, cb) => {
      const chunks = []; r.on('data', (c) => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    assert.equal(res.status, 200, u);
    const out = XLSX.read(res.body);
    const viva = XLSX.utils.sheet_to_json(out.Sheets['VIVA Plan']);
    assert.equal(viva.find((r) => r['Student ID'] === 'old2')['2nd Marker'], 'Dr Three');
    assert.equal(viva.find((r) => r['Student ID'] === 'old4')['2nd Marker'], 'Dr Gone');
    const alloc = XLSX.utils.sheet_to_json(out.Sheets['Allocations']);
    assert.equal(alloc.filter((r) => r['Allocated Title'] === 'Title t1').length, 2, 'duplicates appear exactly as recorded');
  }
  assert.equal((await call('get', '/api/reports/excel', 'mod2', archiveId)).status, 403);
});

test('re-sit: a student from the archive can be enrolled in the new cohort; the archive stays intact', async () => {
  // still in an ACTIVE cohort -> refused
  let r = await call('post', '/api/users', 'mod1', current).send({ username: 'resit1', password: 'password123', role: 'student', name: 'R1' });
  assert.equal(r.status, 400);
  assert.match(r.body.message, /already in this cohort/);

  // o3 failed last year: enrol again with a new password
  r = await call('post', '/api/users', 'mod1', current).send({ username: 'old3', password: 'newpass456', role: 'student', name: 'O3 Re-sit' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.reEnrolled, true);
  const o3 = await db.collection('users').findOne({ _id: ids.old3 });
  assert.equal(String(o3.cohortId), String(current));
  assert.equal(o3.disabled, false);
  assert.ok(o3.previousCohortIds.some((c) => String(c) === String(archiveId)));
  const ok = await request(app).post('/api/auth/login').send({ username: 'old3', password: 'newpass456' });
  assert.equal(ok.status, 200);

  // last year's record for o3 is untouched and still listed in the archive
  assert.equal(await db.collection('allocations').countDocuments({ cohortId: archiveId, studentId: ids.old3 }), 1);
  const users = await call('get', '/api/users', 'admin', archiveId);
  assert.ok(users.body.some((u) => u.username === 'old3'));

  // one preference per student PER cohort
  await db.collection('preferences').createIndex({ cohortId: 1, studentId: 1 }, { unique: true });
  await Preference.create({ studentId: ids.old3, cohortId: current, preferences: [] });
  assert.ok(await Preference.findByStudent(ids.old3, current));
  assert.equal(await Preference.findByStudent(ids.old3, archiveId), null); // o3 had no preference last year

  // a bulk upload re-enrols too, and refuses a student who is in an active cohort
  const csv = 'username,password,role,name,email,capacity\nold2,password789,student,O2 Again,old2@x.ac.uk,\nnew1,password789,student,N1,new1@x.ac.uk,\nsup1,x,supervisor,Dr One,,5\n';
  const up = await call('post', '/api/users/bulk-upload', 'mod1', current).attach('file', Buffer.from(csv), 'u.csv');
  assert.equal(up.status, 200, JSON.stringify(up.body));
  assert.equal(up.body.reEnrolledCount, 1);
  assert.ok(up.body.warnings.some((w) => /new1/.test(w)));
});

test('archived students listed under the archive are not mixed into the new cohort', async () => {
  const cur = await call('get', '/api/users', 'admin', current);
  const names = cur.body.filter((u) => u.role === 'student').map((u) => u.username).sort();
  assert.deepEqual(names, ['new1', 'old2', 'old3', 'resit1']);
});
