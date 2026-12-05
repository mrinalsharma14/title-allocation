'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { allocateSecondMarkers, validateSecondMarkers, SecondMarkerError } = require('../services/secondMarkerAllocator');

const oid = () => new ObjectId();

function makeAllocations(sizes) {
  // sizes: array of how many students each supervisor supervises
  const sups = sizes.map((n, i) => ({ _id: oid(), name: `Dr ${String.fromCharCode(65 + i)}${i}` }));
  const allocations = [];
  sizes.forEach((n, i) => {
    for (let k = 0; k < n; k++) {
      allocations.push({
        studentId: oid(),
        studentName: `St ${i}-${k}`,
        studentUsername: `u${String(i).padStart(2, '0')}${String(k).padStart(3, '0')}`,
        title: `T ${i}-${k}`,
        supervisorId: sups[i]._id,
        supervisorName: sups[i].name
      });
    }
  });
  return { sups, allocations };
}

function checkAllRules(allocations, result) {
  const violations = validateSecondMarkers({ allocations, assignments: result.assignments });
  assert.deepEqual(violations, []);
  // independent re-check, not using the validator
  assert.equal(result.assignments.length, allocations.length);
  const seen = new Set();
  const marks = new Map();
  const supervises = new Map();
  allocations.forEach((a) => supervises.set(a.supervisorId.toString(), (supervises.get(a.supervisorId.toString()) || 0) + 1));
  result.assignments.forEach((x) => {
    const sid = x.studentId.toString();
    assert.ok(!seen.has(sid), 'dissertation listed twice');
    seen.add(sid);
    assert.ok(x.secondMarkerId, 'every dissertation has a second marker');
    assert.notEqual(x.secondMarkerId.toString(), x.supervisorId.toString(), 'nobody marks their own student');
    marks.set(x.secondMarkerId.toString(), (marks.get(x.secondMarkerId.toString()) || 0) + 1);
  });
  supervises.forEach((n, id) => assert.equal(marks.get(id) || 0, n, 'workload equals supervision count'));
  marks.forEach((n, id) => assert.equal(supervises.get(id) || 0, n, 'only supervisors mark, with equal load'));
}

test('equal groups: simple swap, everyone has exactly one partner', () => {
  const { allocations } = makeAllocations([4, 4]);
  const res = allocateSecondMarkers({ allocations });
  checkAllRules(allocations, res);
  res.statistics.supervisorPairStats.forEach((s) => assert.equal(s.uniquePairs, 1));
});

test('uneven groups are balanced exactly', () => {
  const { allocations } = makeAllocations([5, 3, 2, 1, 4]);
  checkAllRules(allocations, allocateSecondMarkers({ allocations }));
});

test('supervisor with zero students marks nothing and is not required', () => {
  const { allocations } = makeAllocations([3, 0, 3]);
  const res = allocateSecondMarkers({ allocations });
  checkAllRules(allocations, res);
});

test('INFEASIBLE: a supervisor with more than half of the dissertations is reported clearly', () => {
  const { allocations } = makeAllocations([6, 2]);
  assert.throws(
    () => allocateSecondMarkers({ allocations }),
    (e) => e instanceof SecondMarkerError && e.code === 'INFEASIBLE' && /supervises 6 of 8/.test(e.message) && e.details.offenders.length === 1
  );
});

test('INFEASIBLE: a single supervisor can never be second-marked by anyone else', () => {
  const { allocations } = makeAllocations([5]);
  assert.throws(() => allocateSecondMarkers({ allocations }), (e) => e.code === 'INFEASIBLE');
});

test('exactly half is allowed (boundary)', () => {
  const { allocations } = makeAllocations([5, 5]);
  checkAllRules(allocations, allocateSecondMarkers({ allocations }));
  const { allocations: a2 } = makeAllocations([4, 2, 2]);
  checkAllRules(a2, allocateSecondMarkers({ allocations: a2 }));
});

test('MISSING_SUPERVISOR: dissertations without a supervisor are refused with the student names', () => {
  const { allocations } = makeAllocations([2, 2]);
  allocations.push({ studentId: oid(), studentName: 'Orphan Student', studentUsername: 'orph', supervisorId: null });
  assert.throws(
    () => allocateSecondMarkers({ allocations }),
    (e) => e.code === 'MISSING_SUPERVISOR' && /Orphan Student/.test(e.message)
  );
});

test('empty input is fine', () => {
  const res = allocateSecondMarkers({ allocations: [] });
  assert.deepEqual(res.assignments, []);
});

test('deterministic by default; a different seed regenerates a different valid allocation', () => {
  const { allocations } = makeAllocations([4, 4, 3, 3, 2]);
  const a = allocateSecondMarkers({ allocations });
  const b = allocateSecondMarkers({ allocations });
  const key = (r) => r.assignments.map((x) => `${x.studentUsername}>${x.secondMarkerId}`).join('|');
  assert.equal(key(a), key(b));
  let different = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = allocateSecondMarkers({ allocations, seed });
    checkAllRules(allocations, r);
    if (key(r) !== key(a)) different++;
  }
  assert.ok(different >= 8, `regeneration should usually differ (differed ${different}/10)`);
});

test('PROPERTY: 1000 random feasible cohorts always satisfy every rule', () => {
  let s = 12345;
  const r = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
  let tested = 0;
  while (tested < 1000) {
    const nSup = 2 + Math.floor(r() * 9);
    const sizes = Array.from({ length: nSup }, () => Math.floor(r() * 9));
    const N = sizes.reduce((x, y) => x + y, 0);
    if (N === 0) continue;
    const feasible = sizes.every((n) => n <= N - n);
    const { allocations } = makeAllocations(sizes);
    if (!feasible) {
      assert.throws(() => allocateSecondMarkers({ allocations }), (e) => e.code === 'INFEASIBLE');
      continue;
    }
    checkAllRules(allocations, allocateSecondMarkers({ allocations }));
    checkAllRules(allocations, allocateSecondMarkers({ allocations, seed: tested + 1 }));
    tested++;
  }
});

test('"few distinct partners": equal-sized groups pair up in a single cycle', () => {
  const { allocations } = makeAllocations([3, 3, 3, 3, 3, 3]);
  const res = allocateSecondMarkers({ allocations });
  checkAllRules(allocations, res);
  res.statistics.supervisorPairStats.forEach((s) => assert.equal(s.uniquePairs, 1));
});

// ---------- the validator must catch every kind of broken data -------------------------------
test('validator: catches own-student, duplicate, missing and wrong workload', () => {
  const { allocations } = makeAllocations([2, 2]);
  const good = allocateSecondMarkers({ allocations }).assignments;

  // 1. own student
  let bad = good.map((x) => ({ ...x }));
  bad[0].secondMarkerId = bad[0].supervisorId;
  assert.ok(validateSecondMarkers({ allocations, assignments: bad }).some((v) => v.rule === 2));

  // 2. duplicate
  bad = [...good, { ...good[0], secondMarkerId: good[1].secondMarkerId }];
  assert.ok(validateSecondMarkers({ allocations, assignments: bad }).some((v) => v.rule === 6));

  // 3. missing
  bad = good.slice(1);
  assert.ok(validateSecondMarkers({ allocations, assignments: bad }).some((v) => v.rule === 4));

  // 4. wrong workload: three supervisors, move one dissertation to a different (valid, non-own) marker
  const three = makeAllocations([2, 2, 2]);
  const ok3 = allocateSecondMarkers({ allocations: three.allocations }).assignments;
  bad = ok3.map((x) => ({ ...x }));
  const victim = bad[0];
  const newMarker = three.sups.find((s) => s._id.toString() !== victim.supervisorId.toString() && s._id.toString() !== victim.secondMarkerId.toString());
  victim.secondMarkerId = newMarker._id;
  const v = validateSecondMarkers({ allocations: three.allocations, assignments: bad });
  assert.ok(v.some((x) => x.rule === 1), 'workload mismatch must be reported');
  assert.ok(!v.some((x) => x.rule === 2), 'but it is not an own-student problem');
});

test('validator: a changed supervision after generation is detected as stale', () => {
  const { allocations, sups } = makeAllocations([3, 3]);
  const saved = allocateSecondMarkers({ allocations }).assignments;
  // admin moves one student to the other supervisor afterwards
  const changed = allocations.map((a) => ({ ...a }));
  changed[0].supervisorId = sups[1]._id;
  changed[0].supervisorName = sups[1].name;
  assert.ok(validateSecondMarkers({ allocations: changed, assignments: saved }).length > 0);
});
