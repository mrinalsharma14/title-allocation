'use strict';

/**
 * Title allocation (pure logic - no database access, so it can be unit tested).
 *
 * Algorithm of choice: Gale-Shapley / Deferred Acceptance, students proposing.
 *
 *  - Every title can be held by exactly ONE student (capacity 1). A title can therefore never
 *    be allocated to two students.
 *  - Students propose to their titles in preference order (rank 1, 2, 3, 4, 5).
 *  - A title keeps the proposal it prefers. Its preference order is:
 *        1. the rank the student gave it (rank 1 beats rank 2 ...), then
 *        2. who submitted first (first come, first served), then
 *        3. student id (only so that the result is deterministic).
 *  - A displaced student carries on down their list ("allocated one of their remaining choices").
 *  - Supervisor capacity is NOT part of the matching. If a student wins a title whose own
 *    supervisor is already full, the student keeps the title and is moved to a supervisor
 *    who still has free slots.
 *  - A student whose choices are all taken (or who submitted nothing) receives the placeholder
 *    title 'To decide with supervisor' and a supervisor with free slots. Never a title that
 *    somebody else holds.
 *
 * Before returning, the result is checked against hard invariants (no duplicate title, one
 * allocation per student, no supervisor over capacity). If one fails an Error is thrown and
 * nothing is saved by the caller.
 */

const { ObjectId } = require('mongodb');

const PLACEHOLDER_TITLE = 'To decide with supervisor';

const idStr = (v) => (v === null || v === undefined ? null : v.toString());

const toMs = (d) => {
  const t = d ? new Date(d).getTime() : 0;
  return Number.isFinite(t) ? t : 0;
};

/** The moment that decides "first come, first served" for a preference document. */
const queueTime = (pref) => toMs(pref && (pref.lastSubmittedAt || pref.submittedAt));

/** Strict total order: negative when A has priority over B. */
function comparePriority(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.time !== b.time) return a.time - b.time;
  return a.studentId < b.studentId ? -1 : a.studentId > b.studentId ? 1 : 0;
}

function allocateTitles({ students, supervisors, titles, preferences }) {
  students = students || [];
  supervisors = supervisors || [];
  titles = titles || [];
  preferences = preferences || [];

  const now = new Date();
  const studentById = new Map(students.map((s) => [idStr(s._id), s]));
  const titleById = new Map(titles.map((t) => [idStr(t._id), t]));

  // ---- supervisor capacity book-keeping -------------------------------------------------
  const sup = new Map();
  supervisors.forEach((s) => {
    const cap = Math.max(0, parseInt(s.capacity, 10) || 0);
    sup.set(idStr(s._id), { doc: s, capacity: cap, current: 0, remaining: cap });
  });
  const take = (supervisorId) => {
    const c = sup.get(idStr(supervisorId));
    c.current += 1;
    c.remaining -= 1;
  };
  // Supervisor with most free slots first; ties by name then id so the result is stable.
  const pickSupervisorWithRoom = () => {
    let best = null;
    for (const [id, c] of sup) {
      if (c.remaining <= 0) continue;
      if (
        !best ||
        c.remaining > best.c.remaining ||
        (c.remaining === best.c.remaining &&
          String(c.doc.name || '').localeCompare(String(best.c.doc.name || '')) < 0)
      ) {
        best = { id, c };
      }
    }
    return best;
  };

  const allocations = [];
  const capacityConflicts = [];
  const allocatedStudents = new Set();

  // ---- preference documents of students that belong to this cohort ----------------------
  const prefByStudent = new Map();
  preferences.forEach((p) => {
    const sid = idStr(p.studentId);
    if (studentById.has(sid)) prefByStudent.set(sid, p);
  });

  // ---- 1. approved custom titles --------------------------------------------------------
  // The supervisor was chosen by the administrator when the custom title was approved.
  for (const pref of prefByStudent.values()) {
    const ct = pref.customTitle;
    if (!ct || ct.status !== 'approved') continue;
    const sid = idStr(pref.studentId);
    const student = studentById.get(sid);

    let supervisor = null;
    if (ct.approvedSupervisorId) {
      supervisor = (sup.get(idStr(ct.approvedSupervisorId)) || {}).doc || null;
    } else {
      supervisor =
        supervisors.find((s) => s.username === ct.supervisorUsername || s.name === ct.supervisorName) || null;
    }
    if (!supervisor) continue; // reported below as UNALLOCATED_STUDENTS

    const cap = sup.get(idStr(supervisor._id));
    if (cap.remaining > 0) {
      take(supervisor._id);
      allocations.push({
        studentId: student._id,
        studentName: student.name,
        studentUsername: student.username,
        titleId: new ObjectId(), // custom titles are not entries in the title list
        title: ct.title + '*',
        supervisorId: supervisor._id,
        supervisorName: supervisor.name,
        isCustomTitle: true,
        isApprovedCustomTitle: true,
        needsSupervisor: false,
        allocatedAt: now
      });
      allocatedStudents.add(sid);
    } else {
      capacityConflicts.push({
        studentId: student._id,
        studentName: student.name,
        studentUsername: student.username,
        customTitle: ct.title,
        preferredSupervisorId: supervisor._id,
        preferredSupervisorName: supervisor.name,
        supervisorCapacity: cap.capacity,
        supervisorCurrent: cap.current,
        conflictType: 'CAPACITY_EXCEEDED'
      });
    }
  }

  // ---- 2. deferred acceptance for everyone who is still to be matched --------------------
  // Participants: students with a preference document that did not get a custom title and
  // are not waiting on a capacity conflict.
  const conflictStudentIds = new Set(capacityConflicts.map((c) => idStr(c.studentId)));
  const participants = [];
  for (const [sid, pref] of prefByStudent) {
    if (allocatedStudents.has(sid) || conflictStudentIds.has(sid)) continue;
    if (pref.customTitle && pref.customTitle.status === 'approved') continue;

    const seen = new Set();
    const list = (pref.preferences || [])
      .map((p) => ({ titleId: idStr(p.titleId), rank: Number(p.rank) }))
      .filter((p) => p.titleId && Number.isFinite(p.rank))
      .sort((a, b) => a.rank - b.rank)
      .filter((p) => {
        if (seen.has(p.titleId) || !titleById.has(p.titleId)) return false; // duplicate / not approved
        seen.add(p.titleId);
        return true;
      });

    participants.push({ sid, student: studentById.get(sid), list, next: 0, time: queueTime(pref) });
  }
  // Process in submission order. (The outcome of deferred acceptance does not depend on the
  // order, this only keeps runs reproducible.)
  participants.sort((a, b) => a.time - b.time || (a.sid < b.sid ? -1 : 1));

  const holder = new Map(); // titleId -> { p: participant, rank }
  const queue = [...participants].reverse(); // pop() = earliest submitter
  const unmatched = [];

  const proposalOf = (p, entry) => ({ p, rank: entry.rank, time: p.time, studentId: p.sid });

  while (queue.length > 0) {
    const p = queue.pop();
    if (p.next >= p.list.length) {
      unmatched.push(p); // every choice taken
      continue;
    }
    const entry = p.list[p.next++];
    const proposal = proposalOf(p, entry);
    const current = holder.get(entry.titleId);

    if (!current) {
      holder.set(entry.titleId, proposal);
    } else if (comparePriority(proposal, current) < 0) {
      holder.set(entry.titleId, proposal); // title prefers the new proposal
      queue.push(current.p); // previous holder is free again and tries their next choice
    } else {
      queue.push(p); // rejected, tries next choice
    }
  }

  // ---- 3. choose the supervisor for every matched student -------------------------------
  const matched = [];
  for (const [titleId, h] of holder) {
    const title = titleById.get(titleId);
    matched.push({
      student: h.p.student,
      sid: h.p.sid,
      title,
      titleId,
      rank: h.rank,
      time: h.p.time,
      ownSupervisorId: idStr(title.supervisorId)
    });
  }

  const keyOf = (m) => ({ rank: m.rank, time: m.time, studentId: m.sid });
  const bySupervisor = new Map();
  const noOwnSupervisor = [];
  matched.forEach((m) => {
    if (m.ownSupervisorId && sup.has(m.ownSupervisorId)) {
      if (!bySupervisor.has(m.ownSupervisorId)) bySupervisor.set(m.ownSupervisorId, []);
      bySupervisor.get(m.ownSupervisorId).push(m);
    } else {
      noOwnSupervisor.push(m);
    }
  });

  const keepWithOwnSupervisor = [];
  const needsReassignment = [...noOwnSupervisor];
  for (const [supId, group] of bySupervisor) {
    group.sort((a, b) => comparePriority(keyOf(a), keyOf(b)));
    const room = sup.get(supId).remaining;
    keepWithOwnSupervisor.push(...group.slice(0, room));
    needsReassignment.push(...group.slice(room));
  }

  const pushMatched = (m, supervisorId, reassigned) => {
    const sc = supervisorId ? sup.get(idStr(supervisorId)) : null;
    if (sc) take(supervisorId);
    allocations.push({
      studentId: m.student._id,
      studentName: m.student.name,
      studentUsername: m.student.username,
      titleId: m.title._id,
      title: m.title.title,
      supervisorId: sc ? sc.doc._id : null,
      supervisorName: sc ? sc.doc.name : null,
      originalSupervisorId: reassigned ? m.title.supervisorId || null : null,
      originalSupervisorName: reassigned ? m.title.supervisorName || null : null,
      supervisorReassigned: !!reassigned && !!sc,
      isCustomTitle: false,
      needsSupervisor: !sc,
      preferenceRank: m.rank,
      isTop3: m.rank <= 3,
      allocatedAt: now
    });
    allocatedStudents.add(m.sid);
  };

  keepWithOwnSupervisor.forEach((m) => pushMatched(m, m.ownSupervisorId, false));

  needsReassignment.sort((a, b) => comparePriority(keyOf(a), keyOf(b)));
  needsReassignment.forEach((m) => {
    const pick = pickSupervisorWithRoom();
    pushMatched(m, pick ? pick.id : null, true);
  });

  // ---- 4. placeholder for everybody left: unmatched first (they did submit), then no-prefs --
  const unmatchedSorted = [...unmatched].sort((a, b) => a.time - b.time || (a.sid < b.sid ? -1 : 1));
  const withoutPrefs = students
    .filter((s) => !prefByStudent.has(idStr(s._id)))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

  const placeholder = (student, kind) => {
    const pick = pickSupervisorWithRoom();
    if (pick) take(pick.id);
    allocations.push({
      studentId: student._id,
      studentName: student.name,
      studentUsername: student.username,
      titleId: new ObjectId(),
      title: PLACEHOLDER_TITLE,
      supervisorId: pick ? pick.c.doc._id : null,
      supervisorName: pick ? pick.c.doc.name : null,
      isCustomTitle: false,
      needsSupervisor: !pick,
      isAutoAllocated: true,
      isUnmatched: kind === 'unmatched',
      isPlaceholderTitle: true,
      note:
        kind === 'unmatched'
          ? 'All submitted choices were allocated to other students - title to be agreed with supervisor'
          : 'Automatically allocated - no preferences submitted',
      allocatedAt: now
    });
    allocatedStudents.add(idStr(student._id));
  };

  unmatchedSorted.forEach((p) => placeholder(p.student, 'unmatched'));
  withoutPrefs.forEach((s) => placeholder(s, 'no-preferences'));

  // ---- 5. anyone still without an allocation is reported, never guessed -----------------
  const unallocated = students.filter((s) => !allocatedStudents.has(idStr(s._id)));
  if (unallocated.length > 0) {
    capacityConflicts.push({
      conflictType: 'UNALLOCATED_STUDENTS',
      unallocatedStudents: unallocated.map((s) => ({
        studentId: s._id,
        studentName: s.name,
        studentUsername: s.username
      })),
      message: `${unallocated.length} students could not be allocated (approved custom title blocked by supervisor capacity or supervisor not found)`
    });
  }

  const violations = validateAllocations(allocations, supervisors);
  if (violations.length > 0) {
    throw new Error('Allocation invariant violated: ' + violations.join('; '));
  }

  for (const [supId, c] of sup) {
    if (c.current > c.capacity) {
      capacityConflicts.push({
        conflictType: 'OVER_CAPACITY',
        supervisorId: supId,
        supervisorName: c.doc.name,
        currentAllocations: c.current,
        capacity: c.capacity,
        message: `${c.doc.name} has ${c.current} students but capacity is ${c.capacity}`
      });
    }
  }

  return {
    allocations,
    capacityConflicts,
    statistics: buildStatistics({ allocations, students, sup, capacityConflicts, unallocated, prefByStudent })
  };
}

/**
 * Hard invariants. Returns a list of human readable violations (empty when everything holds).
 * Exported so the same checks can be applied to data that already sits in the database.
 */
function validateAllocations(allocations, supervisors) {
  const problems = [];
  const titleOwner = new Map();
  const studentSeen = new Set();
  const perSupervisor = new Map();

  allocations.forEach((a) => {
    const sid = idStr(a.studentId);
    if (studentSeen.has(sid)) problems.push(`student ${a.studentName || sid} has more than one allocation`);
    studentSeen.add(sid);

    if (!a.isPlaceholderTitle && !a.isCustomTitle) {
      const tid = idStr(a.titleId);
      if (titleOwner.has(tid)) {
        problems.push(`title "${a.title}" is allocated to both ${titleOwner.get(tid)} and ${a.studentName || sid}`);
      } else {
        titleOwner.set(tid, a.studentName || sid);
      }
    }
    if (a.supervisorId) {
      const k = idStr(a.supervisorId);
      perSupervisor.set(k, (perSupervisor.get(k) || 0) + 1);
    }
  });

  (supervisors || []).forEach((s) => {
    const used = perSupervisor.get(idStr(s._id)) || 0;
    const cap = parseInt(s.capacity, 10) || 0;
    if (used > cap) problems.push(`supervisor ${s.name} has ${used} students but capacity ${cap}`);
  });
  return problems;
}

function buildStatistics({ allocations, students, sup, capacityConflicts, unallocated, prefByStudent }) {
  const totalCapacity = [...sup.values()].reduce((n, c) => n + c.capacity, 0);
  const rankCount = (r) => allocations.filter((a) => a.preferenceRank === r).length;
  const regular = allocations.filter((a) => !a.isCustomTitle && !a.isAutoAllocated);
  return {
    totalStudents: students.length,
    totalCapacity,
    totalAllocated: allocations.length,
    unallocatedStudents: unallocated.length,
    studentsWithPreferences: prefByStudent.size,
    studentsWithoutPreferences: students.length - prefByStudent.size,
    studentsWithApprovedCustomTitles: allocations.filter((a) => a.isApprovedCustomTitle).length,
    studentsWithRegularAllocations: regular.length,
    studentsAutoAllocated: allocations.filter((a) => a.isAutoAllocated).length,
    studentsUnmatched: allocations.filter((a) => a.isUnmatched).length,
    studentsNeedingSupervisor: allocations.filter((a) => a.needsSupervisor).length,
    studentsWithReassignedSupervisor: allocations.filter((a) => a.supervisorReassigned).length,
    capacityConflicts: capacityConflicts.length,
    capacityUtilization: totalCapacity > 0 ? ((allocations.filter((a) => a.supervisorId).length / totalCapacity) * 100).toFixed(1) + '%' : '0%',
    preferenceStats: { rank1: rankCount(1), rank2: rankCount(2), rank3: rankCount(3), rank4: rankCount(4), rank5: rankCount(5) },
    supervisorUtilization: [...sup.values()].map((c) => ({
      supervisorName: c.doc.name,
      current: c.current,
      capacity: c.capacity,
      remaining: c.remaining,
      utilization: c.capacity > 0 ? ((c.current / c.capacity) * 100).toFixed(1) + '%' : '0%',
      isOverCapacity: c.current > c.capacity
    })),
    allocationBreakdown: {
      byCustomTitle: allocations.filter((a) => a.isCustomTitle).length,
      byRegularPreferences: regular.length,
      byAutoAllocation: allocations.filter((a) => a.isAutoAllocated).length
    }
  };
}

module.exports = { allocateTitles, validateAllocations, comparePriority, queueTime, PLACEHOLDER_TITLE };
