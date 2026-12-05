'use strict';

/**
 * Second marker allocation (pure logic - no database access).
 *
 * Rules enforced (all of them are re-checked by validateSecondMarkers() after generation):
 *   1. Equal workload       - an academic second-marks exactly as many dissertations as they supervise.
 *   2. Supervisor exclusion - nobody second-marks a dissertation they supervise.
 *   3. One per dissertation - every dissertation has exactly one second marker.
 *   4. Complete allocation  - every dissertation has a second marker.
 *   5. Workload balance     - follows from 1 (second-marking load == supervision load for each academic).
 *   6. No duplicates        - a dissertation never appears twice.
 *   7. Automatic            - generated here, nobody picks individual dissertations by hand.
 *   8. Reallocation         - call again (optionally with a new seed) to get a fresh valid allocation.
 *
 * Why this always works when a solution exists
 * --------------------------------------------
 * Let s(i) be the number of dissertations supervised by academic i and N the total. The
 * second-marking "slots" of academic i are s(i) in number. A valid allocation exists exactly
 * when no academic supervises more than half of all dissertations (s(i) <= N - s(i)), because
 * their dissertations may only go to other people's slots. We lay the dissertations out in
 * blocks grouped by supervisor, lay the slots out in the same block order, and then rotate by
 * `shift` positions. For a shift with  max s(i) <= shift <= N - max s(i)  a block can never land
 * on its own slots, so rules 1-6 hold by construction. Rotating (rather than scattering) keeps
 * each academic's marking concentrated on only a few colleagues.
 */

class SecondMarkerError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'SecondMarkerError';
    this.code = code; // 'MISSING_SUPERVISOR' | 'INFEASIBLE' | 'INTERNAL'
    this.details = details || null;
  }
}

const idStr = (v) => (v === null || v === undefined ? null : v.toString());

// small seeded PRNG so the same seed always gives the same result
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function groupBySupervisor(allocations) {
  const groups = new Map();
  allocations.forEach((a) => {
    const k = idStr(a.supervisorId);
    if (!groups.has(k)) groups.set(k, { id: k, name: a.supervisorName || k, allocations: [] });
    groups.get(k).allocations.push(a);
  });
  return groups;
}

/** Throws SecondMarkerError when the rules cannot be satisfied; explains why. */
function checkFeasible(allocations) {
  const missing = allocations.filter((a) => !a.supervisorId);
  if (missing.length > 0) {
    throw new SecondMarkerError(
      'MISSING_SUPERVISOR',
      `${missing.length} dissertation(s) have no supervisor yet, so second markers cannot be allocated. Assign a supervisor to: ` +
        missing.map((m) => m.studentName || m.studentUsername).join(', '),
      { students: missing.map((m) => ({ studentId: m.studentId, studentName: m.studentName, studentUsername: m.studentUsername })) }
    );
  }
  const groups = groupBySupervisor(allocations);
  const N = allocations.length;
  const offenders = [];
  groups.forEach((g) => {
    const s = g.allocations.length;
    if (s > N - s) {
      offenders.push({ supervisorId: g.id, supervisorName: g.name, supervises: s, othersCanMark: N - s });
    }
  });
  if (offenders.length > 0) {
    throw new SecondMarkerError(
      'INFEASIBLE',
      'The rules cannot all be met with the current supervision. ' +
        offenders
          .map((o) => `${o.supervisorName} supervises ${o.supervises} of ${N} dissertations but all other academics together can only second-mark ${o.othersCanMark}`)
          .join('; ') +
        '. Rebalance supervisors (no academic may supervise more than half of the cohort) and run again.',
      { offenders, total: N }
    );
  }
  return groups;
}

function countDistinctPairs(pairs) {
  return new Set(pairs.map((p) => p.supervisorId + '>' + p.secondMarkerId)).size;
}

/**
 * @param {object}   opts
 * @param {object[]} opts.allocations  one per dissertation: { studentId, studentName, studentUsername, title, supervisorId, supervisorName }
 * @param {number}   [opts.seed=0]     0 = the standard deterministic result; any other number = a different valid result
 * @param {number}   [opts.attempts=300] how many layouts to try when looking for few distinct partners
 * @returns {{ assignments: object[], statistics: object }}
 */
function allocateSecondMarkers({ allocations, seed = 0, attempts = 300 }) {
  allocations = allocations || [];
  const N = allocations.length;
  if (N === 0) return { assignments: [], statistics: buildStatistics([], []) };

  const groups = checkFeasible(allocations);
  const blocks = [...groups.values()].map((g) => ({
    id: g.id,
    name: g.name,
    size: g.allocations.length,
    allocations: [...g.allocations].sort((a, b) => String(a.studentUsername || a.studentId).localeCompare(String(b.studentUsername || b.studentId)))
  }));
  const maxS = Math.max(...blocks.map((b) => b.size));
  const minShift = maxS;
  const maxShift = N - maxS; // >= minShift because checkFeasible passed

  let best = null;
  for (let k = 0; k < attempts; k++) {
    const rand = mulberry32((seed * 7919 + k * 104729 + 17) >>> 0);
    const standard = seed === 0 && k === 0;

    const order = standard
      ? [...blocks].sort((a, b) => b.size - a.size || String(a.name).localeCompare(String(b.name)))
      : shuffle(blocks, rand);
    const shift = standard ? minShift : minShift + Math.floor(rand() * (maxShift - minShift + 1));

    const dissertations = [];
    const slots = [];
    order.forEach((b) => {
      const list = seed === 0 ? b.allocations : shuffle(b.allocations, rand);
      list.forEach((a) => {
        dissertations.push({ a, supervisorId: b.id });
        slots.push(b.id); // one second-marking slot per supervised dissertation
      });
    });

    const pairs = dissertations.map((d, i) => ({ a: d.a, supervisorId: d.supervisorId, secondMarkerId: slots[(i + shift) % N] }));
    const score = countDistinctPairs(pairs);
    if (!best || score < best.score) best = { pairs, score };
    if (seed === 0 && best.score <= 1) break;
  }

  const nameOf = new Map(blocks.map((b) => [b.id, b.name]));
  const byStudent = new Map(best.pairs.map((p) => [idStr(p.a.studentId), p]));
  const assignments = allocations.map((a) => {
    const p = byStudent.get(idStr(a.studentId));
    return {
      studentId: a.studentId,
      studentUsername: a.studentUsername,
      studentName: a.studentName,
      title: a.title,
      supervisorId: a.supervisorId,
      supervisorName: a.supervisorName,
      secondMarkerId: p.secondMarkerId,
      secondMarkerName: nameOf.get(p.secondMarkerId) || 'Unknown'
    };
  });

  // Belt and braces: never hand back something that breaks a rule.
  const violations = validateSecondMarkers({ allocations, assignments });
  if (violations.length > 0) {
    throw new SecondMarkerError('INTERNAL', 'Generated allocation failed validation: ' + violations.map((v) => v.message).join('; '), { violations });
  }

  return { assignments, statistics: buildStatistics(allocations, assignments) };
}

/**
 * Check an allocation (freshly generated or loaded from the database) against every rule.
 * Returns a list of violations; an empty list means the allocation is valid.
 * @param {object[]} opts.allocations  current title allocations (who supervises whom)
 * @param {object[]} opts.assignments  { studentId, secondMarkerId } rows (several rows for one student = duplicate)
 */
function validateSecondMarkers({ allocations, assignments }) {
  const out = [];
  const supervisedBy = new Map(); // studentId -> supervisorId
  const supervisedCount = new Map();
  const nameOf = new Map();

  allocations.forEach((a) => {
    if (!a.supervisorId) {
      out.push({ rule: 4, studentId: a.studentId, message: `${a.studentName || a.studentUsername} has no supervisor, so cannot be second-marked` });
      return;
    }
    supervisedBy.set(idStr(a.studentId), idStr(a.supervisorId));
    supervisedCount.set(idStr(a.supervisorId), (supervisedCount.get(idStr(a.supervisorId)) || 0) + 1);
    nameOf.set(idStr(a.supervisorId), a.supervisorName);
  });

  const perStudent = new Map();
  const markingCount = new Map();
  assignments.forEach((x) => {
    const sid = idStr(x.studentId);
    perStudent.set(sid, (perStudent.get(sid) || 0) + 1);
    if (!supervisedBy.has(sid)) {
      out.push({ rule: 4, studentId: x.studentId, message: `second marker recorded for ${x.studentName || sid}, who is no longer allocated` });
      return;
    }
    const mk = idStr(x.secondMarkerId);
    if (!mk) {
      out.push({ rule: 4, studentId: x.studentId, message: `${x.studentName || sid} has no second marker` });
      return;
    }
    markingCount.set(mk, (markingCount.get(mk) || 0) + 1);
    if (mk === supervisedBy.get(sid)) {
      out.push({ rule: 2, studentId: x.studentId, message: `${x.secondMarkerName || mk} would second-mark their own student ${x.studentName || sid}` });
    }
  });

  supervisedBy.forEach((_sup, sid) => {
    const n = perStudent.get(sid) || 0;
    if (n === 0) out.push({ rule: 4, studentId: sid, message: `dissertation ${sid} has no second marker` });
    if (n > 1) out.push({ rule: 6, studentId: sid, message: `dissertation ${sid} has ${n} second markers` });
  });

  const everyone = new Set([...supervisedCount.keys(), ...markingCount.keys()]);
  everyone.forEach((id) => {
    const supervises = supervisedCount.get(id) || 0;
    const marks = markingCount.get(id) || 0;
    if (supervises !== marks) {
      out.push({ rule: 1, supervisorId: id, message: `${nameOf.get(id) || id} supervises ${supervises} but second-marks ${marks}` });
    }
  });
  return out;
}

function buildStatistics(allocations, assignments) {
  const supervised = new Map();
  allocations.forEach((a) => {
    if (!a.supervisorId) return;
    const k = idStr(a.supervisorId);
    if (!supervised.has(k)) supervised.set(k, { name: a.supervisorName, count: 0 });
    supervised.get(k).count++;
  });
  const marking = new Map();
  const partners = new Map(); // supervisor -> Map(marker -> count)
  assignments.forEach((x) => {
    const mk = idStr(x.secondMarkerId);
    marking.set(mk, (marking.get(mk) || 0) + 1);
    const sk = idStr(x.supervisorId);
    if (!partners.has(sk)) partners.set(sk, new Map());
    partners.get(sk).set(mk, (partners.get(sk).get(mk) || 0) + 1);
  });
  const nameOf = (id) => (supervised.get(id) && supervised.get(id).name) || id;

  let totalPairs = 0;
  let uniquePairs = 0;
  const supervisorPairStats = [...supervised.entries()].map(([id, s]) => {
    const pairs = partners.get(id) || new Map();
    const marks = marking.get(id) || 0;
    totalPairs += marks;
    uniquePairs += pairs.size;
    return {
      supervisorId: id,
      supervisorName: s.name,
      supervisionCount: s.count,
      secondMarkingCount: marks,
      isBalanced: s.count === marks,
      uniquePairs: pairs.size,
      pairs: [...pairs.entries()].map(([m, c]) => `${nameOf(m)} (${c})`),
      pairDetails: [...pairs.entries()].map(([m, c]) => ({ markerName: nameOf(m), count: c }))
    };
  });

  return {
    totalAssignments: assignments.length,
    supervisorPairStats,
    pairingEfficiency: totalPairs > 0 && uniquePairs > 0 ? (totalPairs / uniquePairs).toFixed(2) : 0
  };
}

module.exports = { allocateSecondMarkers, validateSecondMarkers, buildStatistics, SecondMarkerError };
