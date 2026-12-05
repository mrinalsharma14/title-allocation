'use strict';
/**
 * End-to-end test of the real Express app (routes, middleware, models) against an in-memory
 * database stand-in. Covers: module/cohort scoping, module-admin restrictions, the title
 * allocation (no duplicate titles), second markers, per-cohort settings and the report.
 */
process.env.JWT_SECRET = 'test-secret';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');
const { ObjectId } = require('mongodb');
const XLSX = require('xlsx');

const { setDB } = require('../config/database');
const { FakeDb } = require('./fakeDb');
const { validateAllocations } = require('../services/titleAllocator');
const { validateSecondMarkers } = require('../services/secondMarkerAllocator');

const db = new FakeDb();
setDB(db);
const app = require('../server');

const HASH = bcrypt.hashSync('password123', 4);
const tokens = {};
const ids = {};

async function seedUser(username, role, extra = {}) {
  const doc = {
    _id: new ObjectId(), username, password: HASH, role, name: username.toUpperCase(), email: `${username}@x.ac.uk`,
    capacity: 0, createdAt: new Date(), ...extra
  };
  await db.collection('users').insertOne(doc);
  ids[username] = doc._id;
  return doc;
}

async function login(username) {
  const res = await request(app).post('/api/auth/login').send({ username, password: 'password123' });
  assert.equal(res.status, 200, `login ${username}: ${JSON.stringify(res.body)}`);
  tokens[username] = res.body.token;
  return res.body.token;
}

const call = (method, url, user, cohortId) => {
  const r = request(app)[method](url).set('Authorization', 'Bearer ' + tokens[user]);
  return cohortId ? r.set('X-Cohort-Id', String(cohortId)) : r;
};

const A1 = {}, A2 = {}, B1 = {};
let modA, modB;

test('setup: unique indexes behave like the real database', async () => {
  await db.collection('allocations').createIndex({ cohortId: 1, titleId: 1 }, { unique: true });
  await db.collection('allocations').createIndex({ studentId: 1 }, { unique: true });
  await db.collection('secondmarkers').createIndex({ cohortId: 1, studentId: 1 }, { unique: true });
  await seedUser('admin', 'admin');
  await seedUser('ma1', 'moduleAdmin', { moduleIds: [] });
  await seedUser('mb1', 'moduleAdmin', { moduleIds: [] });
  for (const u of ['admin', 'ma1', 'mb1']) await login(u);
});

test('system admin creates modules and cohorts; module admins cannot', async () => {
  let r = await call('post', '/api/modules', 'admin').send({ code: 'cst4090', name: 'Project A' });
  assert.equal(r.status, 201);
  modA = r.body;
  assert.equal(modA.code, 'CST4090');
  r = await call('post', '/api/modules', 'admin').send({ code: 'CST4100', name: 'Project B' });
  modB = r.body;

  r = await call('post', '/api/cohorts', 'admin').send({ moduleId: modA._id, name: '2025/26' });
  assert.equal(r.status, 201); A1.id = r.body._id;
  r = await call('post', '/api/cohorts', 'admin').send({ moduleId: modA._id, name: '2026/27' });
  A2.id = r.body._id;
  r = await call('post', '/api/cohorts', 'admin').send({ moduleId: modB._id, name: '2025/26' });
  B1.id = r.body._id;

  // duplicate names are refused
  r = await call('post', '/api/cohorts', 'admin').send({ moduleId: modA._id, name: '2025/26' });
  assert.equal(r.status, 400);

  // module admins are refused
  r = await call('post', '/api/modules', 'ma1').send({ code: 'X', name: 'x' });
  assert.equal(r.status, 403);
  r = await call('post', '/api/cohorts', 'ma1').send({ moduleId: modA._id, name: 'sneaky' });
  assert.equal(r.status, 403);
});

test('sysadmin gives module admins access to ONE module each', async () => {
  let r = await call('put', `/api/modules/${modA._id}/admins`, 'admin').send({ userIds: [String(ids.ma1)] });
  assert.equal(r.status, 200);
  r = await call('put', `/api/modules/${modB._id}/admins`, 'admin').send({ userIds: [String(ids.mb1)] });
  assert.equal(r.status, 200);

  // they only see their own module / cohorts
  r = await call('get', '/api/cohorts', 'ma1');
  assert.deepEqual(r.body.map((c) => c._id).sort(), [A1.id, A2.id].sort());
  r = await call('get', '/api/modules', 'ma1');
  assert.deepEqual(r.body.map((m) => m.code), ['CST4090']);
  r = await call('get', '/api/cohorts', 'mb1');
  assert.deepEqual(r.body.map((c) => c._id), [B1.id]);

  // only moduleAdmin users can be assigned
  r = await call('put', `/api/modules/${modA._id}/admins`, 'admin').send({ userIds: [String(ids.admin)] });
  assert.equal(r.status, 400);
});

test('module admin cannot touch another module (header tampering, direct ids, running allocation)', async () => {
  // ma1 pretends to work in module B's cohort
  for (const [method, url] of [
    ['get', '/api/users'], ['get', '/api/titles'], ['get', '/api/preferences/all'], ['get', '/api/allocations'],
    ['post', '/api/allocations/run'], ['post', '/api/second-markers/assign'], ['get', '/api/reports/excel']
  ]) {
    const r = await call(method, url, 'ma1', B1.id).send({});
    assert.equal(r.status, 403, `${method.toUpperCase()} ${url} must be refused for another module (got ${r.status})`);
  }
  // …and mb1 cannot reach module A
  const r = await call('post', '/api/allocations/run', 'mb1', A1.id).send({});
  assert.equal(r.status, 403);
  // no cohort chosen and several available -> asked to choose
  const r2 = await call('post', '/api/allocations/run', 'ma1').send({});
  assert.equal(r2.status, 400);
  assert.equal(r2.body.code, 'COHORT_REQUIRED');
});

test('bulk upload goes into the chosen cohort; existing supervisor can join a second cohort', async () => {
  const csv = [
    'username,password,role,name,email,capacity',
    'sup1,password123,supervisor,Dr One,sup1@mdx.ac.mu,3',
    'sup2,password123,supervisor,Dr Two,sup2@mdx.ac.mu,3',
    'sup3,password123,supervisor,Dr Three,sup3@mdx.ac.mu,3',
    'sup4,password123,supervisor,Dr Four,sup4@mdx.ac.mu,3',
    ...Array.from({ length: 12 }, (_, i) => `a1st${i + 1},password123,student,Student A1-${i + 1},a1st${i + 1}@live.mdx.ac.uk,`)
  ].join('\n');
  let r = await call('post', '/api/users/bulk-upload', 'ma1', A1.id).attach('file', Buffer.from(csv), 'users.csv');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.createdCount, 16);

  // without a cohort the upload is refused
  r = await call('post', '/api/users/bulk-upload', 'ma1').attach('file', Buffer.from(csv), 'users.csv');
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'COHORT_REQUIRED');

  // second cohort: sup1 already exists -> added with THIS cohort's capacity
  const csv2 = [
    'username,password,role,name,email,capacity',
    'sup1,password123,supervisor,Dr One,sup1@mdx.ac.mu,2',
    'sup5,password123,supervisor,Dr Five,sup5@mdx.ac.mu,2',
    ...Array.from({ length: 4 }, (_, i) => `a2st${i + 1},password123,student,Student A2-${i + 1},a2st${i + 1}@live.mdx.ac.uk,`)
  ].join('\n');
  r = await call('post', '/api/users/bulk-upload', 'ma1', A2.id).attach('file', Buffer.from(csv2), 'users.csv');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.addedToCohortCount, 1);
  assert.equal(r.body.createdCount, 5);

  // capacities are per cohort
  r = await call('get', '/api/users/supervisors', 'ma1', A1.id);
  assert.equal(r.body.find((s) => s.username === 'sup1').capacity, 3);
  r = await call('get', '/api/users/supervisors', 'ma1', A2.id);
  assert.equal(r.body.find((s) => s.username === 'sup1').capacity, 2);
  assert.equal(r.body.length, 2);

  // module B admin sees none of these people
  r = await call('get', '/api/users', 'mb1', B1.id);
  assert.equal(r.body.length, 0);
  r = await call('get', '/api/users', 'mb1');
  assert.equal(r.body.length, 0);

  // module admin may not create admins
  r = await call('post', '/api/users', 'ma1', A1.id).send({ username: 'evil', password: 'password123', role: 'admin', name: 'x' });
  assert.equal(r.status, 403);

  // module B for later
  const csvB = [
    'username,password,role,name,email,capacity',
    'b1sup,password123,supervisor,Dr B,b1sup@mdx.ac.mu,1',
    'b1st1,password123,student,Student B1,b1st1@live.mdx.ac.uk,'
  ].join('\n');
  r = await call('post', '/api/users/bulk-upload', 'mb1', B1.id).attach('file', Buffer.from(csvB), 'users.csv');
  assert.equal(r.status, 200, JSON.stringify(r.body));

  for (const u of ['sup1', 'sup2', 'sup3', 'sup4', 'sup5', 'b1sup', 'b1st1', ...Array.from({ length: 12 }, (_, i) => `a1st${i + 1}`), ...Array.from({ length: 4 }, (_, i) => `a2st${i + 1}`)]) {
    ids[u] = (await db.collection('users').findOne({ username: u }))._id;
    await login(u);
  }
});

test('supervisors create titles; a supervisor in two cohorts must say which one; module admin approves', async () => {
  // sup1 is in A1 and A2 -> must choose
  let r = await call('post', '/api/titles', 'sup1').send({ title: 'x', description: 'y' });
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'COHORT_REQUIRED');

  // A1: 3 titles for each of sup1..sup4 = 12 titles
  ids.titlesA1 = [];
  for (const s of ['sup1', 'sup2', 'sup3', 'sup4']) {
    for (let k = 1; k <= 3; k++) {
      r = await call('post', '/api/titles', s, A1.id).send({ title: `${s} project ${k}`, description: 'd' });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      ids.titlesA1.push(r.body);
    }
  }
  // A2: titles by sup1 and sup5
  ids.titlesA2 = [];
  for (const s of ['sup1', 'sup5']) {
    for (let k = 1; k <= 3; k++) {
      r = await call('post', '/api/titles', s, A2.id).send({ title: `${s} A2 project ${k}`, description: 'd' });
      ids.titlesA2.push(r.body);
    }
  }
  r = await call('post', '/api/titles', 'b1sup').send({ title: 'B title', description: 'd' });
  assert.equal(r.status, 201);
  ids.titleB = r.body;

  // supervisor sees only the cohort asked for
  r = await call('get', '/api/titles', 'sup1', A1.id);
  assert.equal(r.body.length, 3);
  r = await call('get', '/api/titles', 'sup1', A2.id);
  assert.equal(r.body.length, 3);

  // a supervisor of A1 cannot create titles in B1
  r = await call('post', '/api/titles', 'sup2', B1.id).send({ title: 'sneak', description: 'd' });
  assert.equal(r.status, 403);

  // approval: ma1 can approve A titles but not B's
  for (const t of [...ids.titlesA1, ...ids.titlesA2]) {
    r = await call('patch', `/api/titles/${t._id}/status`, 'ma1').send({ status: 'approved' });
    assert.equal(r.status, 200);
  }
  r = await call('patch', `/api/titles/${ids.titleB._id}/status`, 'ma1').send({ status: 'approved' });
  assert.equal(r.status, 403);
  r = await call('patch', `/api/titles/${ids.titleB._id}/status`, 'mb1').send({ status: 'approved' });
  assert.equal(r.status, 200);
});

test('students only see their cohort\'s titles, and preferences are validated', async () => {
  let r = await call('get', '/api/titles', 'a1st1');
  assert.equal(r.body.length, 12);
  assert.ok(r.body.every((t) => t.cohortId === A1.id));
  r = await call('get', '/api/titles', 'a2st1');
  assert.equal(r.body.length, 6);

  const T = ids.titlesA1;
  const pref = (list) => ({ preferences: list.map((t, i) => ({ titleId: t._id, rank: i + 1, title: t.title, supervisorName: t.supervisorName })) });

  // same title twice
  r = await call('post', '/api/preferences', 'a1st1').send(pref([T[0], T[0], T[1], T[2], T[3]]));
  assert.equal(r.status, 400);
  // title from another cohort
  r = await call('post', '/api/preferences', 'a1st1').send(pref([T[0], T[1], T[2], T[3], ids.titlesA2[0]]));
  assert.equal(r.status, 400);
  // wrong ranks
  r = await call('post', '/api/preferences', 'a1st1').send({ preferences: pref([T[0], T[1], T[2], T[3], T[4]]).preferences.map((p) => ({ ...p, rank: 1 })) });
  assert.equal(r.status, 400);
});

test('per-cohort preference deadline: closing A1 does not close A2', async () => {
  let r = await call('post', '/api/system-settings/preference-deadline', 'ma1', A2.id).send({ deadline: new Date(Date.now() - 1000).toISOString() });
  assert.equal(r.status, 200);
  const T2 = ids.titlesA2;
  const body = { preferences: T2.slice(0, 5).map((t, i) => ({ titleId: t._id, rank: i + 1, title: t.title })) };
  r = await call('post', '/api/preferences', 'a2st1').send(body);
  assert.equal(r.status, 400, 'A2 is closed');
  assert.match(r.body.message, /deadline/);
  r = await call('post', '/api/system-settings/preference-deadline', 'ma1', A2.id).send({ deadline: new Date(Date.now() + 86400000).toISOString() });
  r = await call('post', '/api/preferences', 'a2st1').send(body);
  assert.equal(r.status, 201, 'A2 reopened');

  // A1 was never closed
  r = await call('get', '/api/system-settings/can-edit-preferences', 'a1st1');
  assert.equal(r.body.canEdit, true);
});

test('students submit contested preferences (A1) and an approved custom title', async () => {
  const T = ids.titlesA1;
  const hot = T.slice(0, 4);
  for (let i = 1; i <= 12; i++) {
    if (i === 12) continue; // st12 uses a custom title below
    const list = [hot[i % 4], hot[(i + 1) % 4], hot[(i + 2) % 4], hot[(i + 3) % 4], T[4 + (i % 8)]];
    const r = await call('post', '/api/preferences', `a1st${i}`).send({
      preferences: list.map((t, k) => ({ titleId: t._id, rank: k + 1, title: t.title, supervisorName: t.supervisorName }))
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    await new Promise((res) => setTimeout(res, 3)); // distinct submission times
  }
  // st12 submits normal prefs plus a custom title
  const list = [T[5], T[6], T[7], T[8], T[9]];
  let r = await call('post', '/api/preferences', 'a1st12').send({
    preferences: list.map((t, k) => ({ titleId: t._id, rank: k + 1, title: t.title })),
    customTitle: { title: 'My own idea', supervisorName: 'DR TWO', supervisorUsername: 'sup2' }
  });
  assert.equal(r.status, 201);

  // approval is limited to the module's own cohort
  r = await call('post', `/api/custom-titles/${ids.a1st12}/approve`, 'mb1', B1.id).send({ supervisorId: String(ids.sup2) });
  assert.equal(r.status, 404, 'student is not in cohort B1');
  r = await call('post', `/api/custom-titles/${ids.a1st12}/approve`, 'ma1', A1.id).send({ supervisorId: String(ids.sup2) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
});

test('first-come-first-served time follows the student\'s own edits, not admin actions', async () => {
  const before = await db.collection('preferences').findOne({ studentId: ids.a1st12 });
  assert.ok(before.lastSubmittedAt);
  assert.equal(before.lastSubmittedAt.getTime(), before.submittedAt.getTime(), 'approving the custom title did not move the queue time');

  await new Promise((res) => setTimeout(res, 10));
  const T = ids.titlesA1;
  const r = await call('post', '/api/preferences', 'a1st12').send({
    preferences: [T[5], T[6], T[7], T[8], T[9]].map((t, k) => ({ titleId: t._id, rank: k + 1, title: t.title })),
    customTitle: before.customTitle
  });
  assert.equal(r.status, 200);
  const after = await db.collection('preferences').findOne({ studentId: ids.a1st12 });
  assert.ok(after.lastSubmittedAt.getTime() > before.lastSubmittedAt.getTime(), 'saving again moves the queue time');
  assert.equal(after.submittedAt.getTime(), before.submittedAt.getTime());
});

test('ALLOCATION A1: everyone allocated, no title used twice, capacity respected', async () => {
  // capacity must match students: 4 x 3 = 12
  const r = await call('post', '/api/allocations/run', 'ma1', A1.id).send({});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.allocations, 12);
  assert.equal(r.body.success, true);

  const allocs = await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray();
  assert.equal(allocs.length, 12);

  // THE BUG: no real title is held by two students
  const realTitles = allocs.filter((a) => !a.isPlaceholderTitle && !a.isCustomTitle).map((a) => String(a.titleId));
  assert.equal(new Set(realTitles).size, realTitles.length, 'duplicate title allocated!');

  const sups = await db.collection('users').find({ role: 'supervisor' }).toArray();
  const inCohort = sups.filter((s) => (s.cohorts || []).some((c) => String(c.cohortId) === A1.id))
    .map((s) => ({ ...s, capacity: s.cohorts.find((c) => String(c.cohortId) === A1.id).capacity }));
  assert.deepEqual(validateAllocations(allocs, inCohort), []);

  // each supervisor has exactly 3
  inCohort.forEach((s) => assert.equal(allocs.filter((a) => String(a.supervisorId) === String(s._id)).length, 3));

  // custom title student got sup2 and the starred title
  const custom = allocs.find((a) => a.isCustomTitle);
  assert.equal(custom.studentUsername, 'a1st12');
  assert.equal(custom.supervisorName, 'Dr Two');
  assert.equal(custom.title, 'My own idea*');

  // contested titles: students without any available choice got the placeholder, not a taken title
  const placeholders = allocs.filter((a) => a.isPlaceholderTitle);

  placeholders.forEach((p) => assert.equal(p.title, 'To decide with supervisor'));

  // the settings flags are per cohort
  let s = await call('get', '/api/system-settings/allocation-status', 'ma1', A1.id);
  assert.equal(s.body.allocationCompleted, true);
  s = await call('get', '/api/system-settings/allocation-status', 'ma1', A2.id);
  assert.equal(s.body.allocationCompleted, false);
});

test('database-level guard: a second allocation of the same title is refused', async () => {
  const a = await db.collection('allocations').findOne({ isPlaceholderTitle: { $ne: true }, isCustomTitle: { $ne: true }, cohortId: new ObjectId(A1.id) });
  await assert.rejects(
    db.collection('allocations').insertOne({ studentId: new ObjectId(), cohortId: a.cohortId, titleId: a.titleId, title: a.title }),
    /E11000/
  );
});

test('ALLOCATION A2 runs independently and leaves A1 alone', async () => {
  const beforeA1 = (await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray()).map((a) => String(a._id)).sort();

  // A2 capacity: sup1=2, sup5=2 = 4 students, but only 1 of the 4 submitted preferences
  const r = await call('post', '/api/allocations/run', 'ma1', A2.id).send({});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.allocations, 4);

  const afterA1 = (await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray()).map((a) => String(a._id)).sort();
  assert.deepEqual(afterA1, beforeA1, 'cohort A1 allocation must be untouched by a run for A2');

  const a2 = await db.collection('allocations').find({ cohortId: new ObjectId(A2.id) }).toArray();
  assert.equal(a2.length, 4);
  // sup1 supervises in both cohorts: 3 in A1 and (up to) 2 in A2, counted separately
  const sup1A2 = a2.filter((a) => String(a.supervisorId) === String(ids.sup1)).length;
  assert.ok(sup1A2 <= 2);

  // capacity mismatch is still enforced (per cohort)
  await call('put', `/api/users/${ids.sup5}/capacity`, 'ma1', A2.id).send({ capacity: 5 });
  const bad = await call('post', '/api/allocations/run', 'ma1', A2.id).send({});
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /Capacity mismatch/);
  await call('put', `/api/users/${ids.sup5}/capacity`, 'ma1', A2.id).send({ capacity: 2 });
  // A1 capacities are not affected by a change made in A2
  const s5 = await call('get', '/api/users/supervisors', 'ma1', A1.id);
  assert.equal(s5.body.find((s) => s.username === 'sup1').capacity, 3);
});

test('students see allocations only after publish, and only their own cohort\'s publish flag matters', async () => {
  let r = await call('get', '/api/allocations', 'a1st1');
  assert.deepEqual(r.body, []);
  r = await call('post', '/api/allocations/publish', 'ma1', A1.id).send({});
  assert.equal(r.status, 200);
  r = await call('get', '/api/allocations', 'a1st1');
  assert.equal(r.body.studentUsername, 'a1st1');
  r = await call('get', '/api/allocations', 'a2st1');
  assert.deepEqual(r.body, [], 'A2 not published');
  // a module admin sees allocations when unpublished (previously only "admin" did)
  r = await call('get', '/api/allocations', 'ma1', A2.id);
  assert.equal(r.body.length, 4);
  // supervisor sees only published cohorts
  r = await call('get', '/api/allocations', 'sup1');
  assert.ok(r.body.every((a) => a.cohortId === A1.id));
});

test('SECOND MARKERS A1: valid, stored, regenerable', async () => {
  let r = await call('post', '/api/second-markers/assign', 'ma1', A1.id).send({});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.assignments.length, 12);

  const allocs = await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray();
  const rows = await db.collection('secondmarkers').find({ cohortId: new ObjectId(A1.id) }).toArray();
  assert.equal(rows.length, 12);
  assert.deepEqual(validateSecondMarkers({ allocations: allocs, assignments: rows }), []);
  // each academic marks exactly 3 (= what they supervise), never their own
  ['sup1', 'sup2', 'sup3', 'sup4'].forEach((s) => {
    assert.equal(rows.filter((x) => String(x.secondMarkerId) === String(ids[s])).length, 3);
  });
  assert.ok(rows.every((x) => String(x.secondMarkerId) !== String(x.supervisorId)));

  // GET returns the stored allocation (same row shape as before)
  r = await call('get', '/api/second-markers/assignments', 'ma1', A1.id);
  assert.equal(r.body.length, 12);
  assert.ok(r.body[0].secondMarkerName);

  r = await call('get', '/api/second-markers/status', 'ma1', A1.id);
  assert.equal(r.body.exists, true);
  assert.equal(r.body.isValid, true);

  // regenerate: a fresh valid allocation
  r = await call('post', '/api/second-markers/regenerate', 'ma1', A1.id).send({});
  assert.equal(r.status, 200);
  const rows2 = await db.collection('secondmarkers').find({ cohortId: new ObjectId(A1.id) }).toArray();
  assert.equal(rows2.length, 12);
  assert.deepEqual(validateSecondMarkers({ allocations: allocs, assignments: rows2 }), []);
});

test('SECOND MARKERS: an administrator changing supervision makes the stored result stale; regenerate fixes it', async () => {
  // move one student from sup1 to sup4 (sup4 would then have 4 > capacity 3 -> refused), so first free a slot
  const allocs = await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray();
  const fromSup1 = allocs.find((a) => String(a.supervisorId) === String(ids.sup1));
  const fromSup4 = allocs.find((a) => String(a.supervisorId) === String(ids.sup4));

  // unpublish first (editing after publishing is refused)
  let r = await call('post', '/api/allocations/admin/batch-update-supervisors', 'ma1', A1.id).send({
    changes: [{ allocationId: String(fromSup1._id), newSupervisorId: String(ids.sup4) }]
  });
  assert.equal(r.status, 400, 'published: edits refused');
  await call('post', '/api/allocations/unpublish', 'ma1', A1.id).send({});

  r = await call('post', '/api/allocations/admin/batch-update-supervisors', 'ma1', A1.id).send({
    changes: [{ allocationId: String(fromSup1._id), newSupervisorId: String(ids.sup4) }]
  });
  assert.equal(r.status, 400, 'sup4 would exceed capacity');

  r = await call('post', '/api/allocations/admin/batch-update-supervisors', 'ma1', A1.id).send({
    changes: [
      { allocationId: String(fromSup1._id), newSupervisorId: String(ids.sup4) },
      { allocationId: String(fromSup4._id), newSupervisorId: String(ids.sup1) }
    ]
  });
  assert.equal(r.status, 200);
  assert.equal(r.body.secondMarkersNeedRegeneration, true);

  r = await call('get', '/api/second-markers/status', 'ma1', A1.id);
  // swapping two students between supervisors keeps counts equal but the specific students changed;
  // whichever way it falls, the status must agree with the validator
  const nowAllocs = await db.collection('allocations').find({ cohortId: new ObjectId(A1.id) }).toArray();
  const rows = await db.collection('secondmarkers').find({ cohortId: new ObjectId(A1.id) }).toArray();
  const violations = validateSecondMarkers({ allocations: nowAllocs, assignments: rows });
  assert.equal(r.body.isValid, violations.length === 0);

  r = await call('post', '/api/second-markers/regenerate', 'ma1', A1.id).send({});
  assert.equal(r.status, 200);
  r = await call('get', '/api/second-markers/status', 'ma1', A1.id);
  assert.equal(r.body.isValid, true);
});

test('SECOND MARKERS: impossible requests are explained, nothing half-saved', async () => {
  // A2: sup1 has up to 2 and sup5 up to 2 of 4 -> make it lopsided: 3 vs 1
  const allocs = await db.collection('allocations').find({ cohortId: new ObjectId(A2.id) }).toArray();
  for (const [i, a] of allocs.entries()) {
    await db.collection('allocations').updateOne({ _id: a._id }, { $set: { supervisorId: i < 3 ? ids.sup1 : ids.sup5, supervisorName: i < 3 ? 'SUP1' : 'SUP5' } });
  }
  const r = await call('post', '/api/second-markers/assign', 'ma1', A2.id).send({});
  assert.equal(r.status, 400);
  assert.equal(r.body.code, 'INFEASIBLE');
  assert.match(r.body.message, /supervises 3 of 4/);
  assert.equal((await db.collection('secondmarkers').find({ cohortId: new ObjectId(A2.id) }).toArray()).length, 0);

  // a dissertation without supervisor is refused with the name
  await db.collection('allocations').updateOne({ _id: allocs[0]._id }, { $set: { supervisorId: null, needsSupervisor: true } });
  const r2 = await call('post', '/api/second-markers/assign', 'ma1', A2.id).send({});
  assert.equal(r2.body.code, 'MISSING_SUPERVISOR');
});

test('re-running the allocation clears that cohort\'s stale second markers only', async () => {
  const beforeA1 = (await db.collection('secondmarkers').find({ cohortId: new ObjectId(A1.id) }).toArray()).length;
  assert.equal(beforeA1, 12);
  const r = await call('post', '/api/allocations/run', 'ma1', A2.id).send({});
  assert.equal(r.status, 200);
  assert.equal((await db.collection('secondmarkers').find({ cohortId: new ObjectId(A1.id) }).toArray()).length, 12, 'A1 kept');
});

test('REPORT: per-cohort workbook with allocation and viva plan sheets', async () => {
  const r = await call('get', '/api/reports/excel', 'ma1', A1.id).buffer().parse((res, cb) => {
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => cb(null, Buffer.concat(chunks)));
  });
  assert.equal(r.status, 200);
  assert.match(r.headers['content-disposition'], /CST4090_2025_26/);
  const wb = XLSX.read(r.body, { type: 'buffer' });
  assert.deepEqual(wb.SheetNames, ['Allocations', 'VIVA Plan']);
  const viva = XLSX.utils.sheet_to_json(wb.Sheets['VIVA Plan']);
  assert.ok(viva.filter((x) => x['2nd Marker']).length >= 12);
  const alloc = XLSX.utils.sheet_to_json(wb.Sheets['Allocations']);
  assert.ok(!alloc.some((x) => /\*\*$/.test(String(x['Allocated Title']))), 'custom title no longer gets two asterisks');
});

test('deleting: module admin cannot delete users of another module; supervisors leave a cohort, not the system', async () => {
  let r = await call('delete', `/api/users/${ids.a1st1}`, 'mb1', B1.id);
  assert.equal(r.status, 403);

  r = await call('delete', `/api/users/${ids.sup1}`, 'ma1', A2.id);
  assert.equal(r.status, 200);
  assert.match(r.body.message, /removed from this cohort/);
  const sup1 = await db.collection('users').findOne({ _id: ids.sup1 });
  assert.equal(sup1.cohorts.length, 1);
  assert.equal(String(sup1.cohorts[0].cohortId), A1.id);
});

test('verify endpoint now really validates the token', async () => {
  let r = await call('get', '/api/auth/verify', 'ma1');
  assert.equal(r.status, 200);
  r = await request(app).get('/api/auth/verify').set('Authorization', 'Bearer nonsense');
  assert.equal(r.status, 401);
});
