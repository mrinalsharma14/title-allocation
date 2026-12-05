'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { allocateTitles, validateAllocations, comparePriority, PLACEHOLDER_TITLE } = require('../services/titleAllocator');

// ---------- helpers --------------------------------------------------------------------
const oid = () => new ObjectId();
const mkSup = (name, capacity) => ({ _id: oid(), name, username: name.toLowerCase(), capacity });
const mkStudent = (n) => ({ _id: oid(), name: `Student ${n}`, username: `s${n}` });
const mkTitle = (sup, n) => ({ _id: oid(), title: `${sup.name} title ${n}`, supervisorId: sup._id, supervisorName: sup.name, status: 'approved' });
const mkPref = (student, titles, minutes, extra = {}) => ({
  studentId: student._id,
  preferences: titles.map((t, i) => ({ titleId: t._id, rank: i + 1, title: t.title })),
  submittedAt: new Date(Date.UTC(2025, 0, 1, 0, minutes)),
  ...extra
});

function assertNoDuplicateTitles(allocations) {
  const seen = new Set();
  allocations.forEach((a) => {
    if (a.isPlaceholderTitle || a.isCustomTitle) return;
    const k = a.titleId.toString();
    assert.ok(!seen.has(k), `title ${a.title} allocated twice`);
    seen.add(k);
  });
}

// ---------- the reported bug ---------------------------------------------------------------
test('REGRESSION: students whose choices are all taken never receive somebody else\'s title', () => {
  // 6 students, but they all only want the same 3 titles -> 3 of them cannot get any choice.
  const s1 = mkSup('Alice', 3), s2 = mkSup('Bob', 3);
  const t = [mkTitle(s1, 1), mkTitle(s1, 2), mkTitle(s2, 1), mkTitle(s2, 2), mkTitle(s2, 3)];
  const students = [1, 2, 3, 4, 5, 6].map(mkStudent);
  const preferences = students.map((st, i) => mkPref(st, [t[0], t[1], t[2], t[0], t[1]].slice(0, 3).concat([t[2], t[0]]).slice(0, 5), i));
  // duplicates inside a list are ignored; every student effectively lists only t0,t1,t2
  const res = allocateTitles({ students, supervisors: [s1, s2], titles: t, preferences });

  assert.equal(res.allocations.length, 6);
  assertNoDuplicateTitles(res.allocations);
  const real = res.allocations.filter((a) => !a.isPlaceholderTitle);
  const placeholders = res.allocations.filter((a) => a.isPlaceholderTitle);
  assert.equal(real.length, 3);
  assert.equal(placeholders.length, 3);
  placeholders.forEach((a) => assert.equal(a.title, PLACEHOLDER_TITLE));
  assert.deepEqual(validateAllocations(res.allocations, [s1, s2]), []);
});

// ---------- requirement 4 --------------------------------------------------------------------
test('First come first served: same top choice, earlier submission gets it', () => {
  const s = mkSup('Alice', 2);
  const [t1, t2] = [mkTitle(s, 1), mkTitle(s, 2)];
  const [a, b] = [mkStudent(1), mkStudent(2)];
  const preferences = [mkPref(b, [t1, t2], 5), mkPref(a, [t1, t2], 10)]; // b submitted first
  const { allocations } = allocateTitles({ students: [a, b], supervisors: [s], titles: [t1, t2], preferences });
  const by = Object.fromEntries(allocations.map((x) => [x.studentUsername, x]));
  assert.equal(by.s2.title, t1.title);
  assert.equal(by.s2.preferenceRank, 1);
  assert.equal(by.s1.title, t2.title); // loser gets next choice
  assert.equal(by.s1.preferenceRank, 2);
});

test('Rank beats submit time: a rank-1 claim outranks an earlier rank-3 claim', () => {
  const s = mkSup('Alice', 3);
  const [t1, t2, t3] = [mkTitle(s, 1), mkTitle(s, 2), mkTitle(s, 3)];
  const [early, late, x] = [mkStudent(1), mkStudent(2), mkStudent(3)];
  const preferences = [
    mkPref(early, [t2, t3, t1], 1), // early: wants t1 only 3rd
    mkPref(late, [t1, t2, t3], 50) // late: wants t1 1st
  ];
  const { allocations } = allocateTitles({ students: [early, late, x], supervisors: [s], titles: [t1, t2, t3], preferences });
  const by = Object.fromEntries(allocations.map((a) => [a.studentUsername, a]));
  assert.equal(by.s2.title, t1.title); // late gets its first choice
  assert.equal(by.s1.title, t2.title); // early still gets its first choice
});

test('A displaced student is moved on to their next choice (deferred acceptance, not greedy)', () => {
  const s = mkSup('Alice', 3);
  const [t1, t2, t3] = [mkTitle(s, 1), mkTitle(s, 2), mkTitle(s, 3)];
  const [a, b, c] = [mkStudent(1), mkStudent(2), mkStudent(3)];
  // a proposes t1 first (earliest) but c has t1 at rank 1 while a has it at rank 2 -> a is displaced later
  const preferences = [
    mkPref(a, [t2, t1, t3], 1),
    mkPref(b, [t2, t3, t1], 2),
    mkPref(c, [t1, t2, t3], 3)
  ];
  const { allocations } = allocateTitles({ students: [a, b, c], supervisors: [s], titles: [t1, t2, t3], preferences });
  const by = Object.fromEntries(allocations.map((x) => [x.studentUsername, x.title]));
  assert.equal(by.s3, t1.title);
  assert.equal(by.s1, t2.title);
  assert.equal(by.s2, t3.title);
});

test('Supervisor full but title free: student keeps the title and is moved to a supervisor with space', () => {
  const full = mkSup('Full', 1), roomy = mkSup('Roomy', 2);
  const tf1 = mkTitle(full, 1), tf2 = mkTitle(full, 2);
  const [a, b, c] = [mkStudent(1), mkStudent(2), mkStudent(3)];
  const preferences = [mkPref(a, [tf1], 1), mkPref(b, [tf2], 2), mkPref(c, [tf1], 3)];
  const res = allocateTitles({ students: [a, b, c], supervisors: [full, roomy], titles: [tf1, tf2], preferences });
  const by = Object.fromEntries(res.allocations.map((x) => [x.studentUsername, x]));
  assert.equal(by.s1.title, tf1.title);
  assert.equal(by.s2.title, tf2.title);
  assert.equal(by.s1.supervisorName, 'Full'); // earlier rank-1 student keeps own supervisor
  assert.equal(by.s2.supervisorName, 'Roomy');
  assert.equal(by.s2.supervisorReassigned, true);
  assert.equal(by.s2.originalSupervisorName, 'Full');
  assert.equal(by.s3.title, PLACEHOLDER_TITLE); // t1 already taken -> placeholder
  assert.equal(by.s3.supervisorName, 'Roomy');
  assert.deepEqual(validateAllocations(res.allocations, [full, roomy]), []);
});

test('Students without preferences get the placeholder title and a supervisor with space', () => {
  const s = mkSup('Alice', 2);
  const t = mkTitle(s, 1);
  const [a, b] = [mkStudent(1), mkStudent(2)];
  const res = allocateTitles({ students: [a, b], supervisors: [s], titles: [t], preferences: [mkPref(a, [t], 1)] });
  const by = Object.fromEntries(res.allocations.map((x) => [x.studentUsername, x]));
  assert.equal(by.s1.title, t.title);
  assert.equal(by.s2.title, PLACEHOLDER_TITLE);
  assert.equal(by.s2.isAutoAllocated, true);
});

test('Approved custom title allocates to the approved supervisor; capacity conflict is reported, not hidden', () => {
  const s = mkSup('Alice', 1);
  const [a, b] = [mkStudent(1), mkStudent(2)];
  const approved = (st) => ({ studentId: st._id, preferences: [], customTitle: { title: 'My idea', status: 'approved', approvedSupervisorId: s._id }, submittedAt: new Date(1) });
  const res = allocateTitles({ students: [a, b], supervisors: [s], titles: [], preferences: [approved(a), approved(b)] });
  assert.equal(res.allocations.length, 1);
  assert.ok(res.capacityConflicts.some((c) => c.conflictType === 'CAPACITY_EXCEEDED'));
  assert.ok(res.capacityConflicts.some((c) => c.conflictType === 'UNALLOCATED_STUDENTS'));
});

test('Preference entries for unapproved/unknown titles are ignored', () => {
  const s = mkSup('Alice', 1);
  const t = mkTitle(s, 1);
  const ghost = { _id: oid(), title: 'not approved' };
  const a = mkStudent(1);
  const res = allocateTitles({ students: [a], supervisors: [s], titles: [t], preferences: [mkPref(a, [ghost, t], 1)] });
  assert.equal(res.allocations[0].title, t.title);
  assert.equal(res.allocations[0].preferenceRank, 2);
});

test('Latest submission time (lastSubmittedAt) is what first-come-first-served uses', () => {
  const s = mkSup('Alice', 2);
  const [t1, t2] = [mkTitle(s, 1), mkTitle(s, 2)];
  const [a, b] = [mkStudent(1), mkStudent(2)];
  const pa = mkPref(a, [t1, t2], 1, { lastSubmittedAt: new Date(Date.UTC(2025, 0, 1, 5)) }); // edited late
  const pb = mkPref(b, [t1, t2], 3);
  const { allocations } = allocateTitles({ students: [a, b], supervisors: [s], titles: [t1, t2], preferences: [pa, pb] });
  const by = Object.fromEntries(allocations.map((x) => [x.studentUsername, x.title]));
  assert.equal(by.s2, t1.title);
  assert.equal(by.s1, t2.title);
});

// ---------- randomised property tests --------------------------------------------------------
function rng(seed) {
  let x = seed >>> 0;
  return () => ((x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9) >>> 0) / 4294967296);
}

function randomInstance(seed) {
  const r = rng(seed);
  const nSup = 2 + Math.floor(r() * 5);
  const sups = Array.from({ length: nSup }, (_, i) => mkSup(`Sup${i}`, 0));
  const nStudents = 3 + Math.floor(r() * 30);
  // capacities that add up to exactly nStudents (the system requires this)
  for (let k = 0; k < nStudents; k++) sups[Math.floor(r() * nSup)].capacity += 1;
  const nTitles = Math.max(2, Math.floor(nStudents * (0.3 + r() * 1.2)));
  const titles = Array.from({ length: nTitles }, (_, i) => mkTitle(sups[Math.floor(r() * nSup)], i));
  const students = Array.from({ length: nStudents }, (_, i) => mkStudent(i));
  const prefs = [];
  students.forEach((st, i) => {
    if (r() < 0.1) return; // no preferences submitted
    const pool = [...titles];
    const mine = [];
    const hot = Math.min(titles.length, 3);
    for (let k = 0; k < Math.min(5, titles.length); k++) {
      // bias towards a few "popular" titles to force lots of contention
      const idx = r() < 0.6 ? Math.floor(r() * Math.min(hot, pool.length)) : Math.floor(r() * pool.length);
      mine.push(pool.splice(idx, 1)[0]);
    }
    prefs.push(mkPref(st, mine, Math.floor(r() * 600), r() < 0.2 ? { lastSubmittedAt: new Date(Date.UTC(2025, 0, 2, 0, Math.floor(r() * 600))) } : {}));
  });
  return { students, supervisors: sups, titles, preferences: prefs };
}

test('PROPERTY: 500 random instances - no duplicate titles, one allocation each, capacity respected, everyone allocated', () => {
  for (let seed = 1; seed <= 500; seed++) {
    const inst = randomInstance(seed);
    const res = allocateTitles(inst);
    assertNoDuplicateTitles(res.allocations);
    assert.equal(res.allocations.length, inst.students.length, `seed ${seed}: everybody allocated`);
    assert.equal(new Set(res.allocations.map((a) => a.studentId.toString())).size, inst.students.length);
    assert.deepEqual(validateAllocations(res.allocations, inst.supervisors), [], `seed ${seed}`);
    assert.equal(res.capacityConflicts.length, 0, `seed ${seed}`);
    assert.ok(res.allocations.every((a) => !a.needsSupervisor), `seed ${seed}: everyone has a supervisor`);
  }
});

test('PROPERTY: matching is stable (no student and title would both prefer each other)', () => {
  for (let seed = 1000; seed < 1300; seed++) {
    const inst = randomInstance(seed);
    const res = allocateTitles(inst);
    const prefByStudent = new Map(inst.preferences.map((p) => [p.studentId.toString(), p]));
    const holderOf = new Map(res.allocations.filter((a) => !a.isPlaceholderTitle).map((a) => [a.titleId.toString(), a]));
    const wonRank = new Map(res.allocations.filter((a) => !a.isPlaceholderTitle).map((a) => [a.studentId.toString(), a.preferenceRank]));

    for (const st of inst.students) {
      const pref = prefByStudent.get(st._id.toString());
      if (!pref) continue;
      const timeOf = new Date(pref.lastSubmittedAt || pref.submittedAt).getTime();
      const currentRank = wonRank.get(st._id.toString()) ?? Infinity;
      const seen = new Set();
      for (const p of [...pref.preferences].sort((x, y) => x.rank - y.rank)) {
        const tid = p.titleId.toString();
        if (seen.has(tid)) continue;
        seen.add(tid);
        if (p.rank >= currentRank) break; // only titles the student likes MORE than what they got
        const h = holderOf.get(tid);
        assert.ok(h, `seed ${seed}: student prefers an UNUSED title (should have been matched)`);
        const hp = prefByStudent.get(h.studentId.toString());
        const holderKey = { rank: h.preferenceRank, time: new Date(hp.lastSubmittedAt || hp.submittedAt).getTime(), studentId: h.studentId.toString() };
        const mine = { rank: p.rank, time: timeOf, studentId: st._id.toString() };
        assert.ok(comparePriority(holderKey, mine) < 0, `seed ${seed}: blocking pair found`);
      }
    }
  }
});

test('PROPERTY: re-running with the same input gives the same result', () => {
  const inst = randomInstance(77);
  const strip = (r) => r.allocations.map((a) => [a.studentUsername, a.isPlaceholderTitle ? 'P' : a.title, a.supervisorName]).sort();
  assert.deepEqual(strip(allocateTitles(inst)), strip(allocateTitles(inst)));
});

test('validateAllocations detects a duplicated title (guard against old behaviour)', () => {
  const s = mkSup('A', 5);
  const t = mkTitle(s, 1);
  const bad = [
    { studentId: oid(), studentName: 'x', titleId: t._id, title: t.title, supervisorId: s._id },
    { studentId: oid(), studentName: 'y', titleId: t._id, title: t.title, supervisorId: s._id }
  ];
  assert.equal(validateAllocations(bad, [s]).length, 1);
});
