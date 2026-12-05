const Allocation = require('../models/Allocation');
const Preference = require('../models/Preference');
const Title = require('../models/Title');
const User = require('../models/User');
const SystemSettings = require('../models/SystemSettings');
const SecondMarker = require('../models/SecondMarker');
const { isAdminRole } = require('../middleware/auth');
const { allocateTitles } = require('../services/titleAllocator');

const idStr = (v) => (v === null || v === undefined ? null : v.toString());

// Adds the student's e-mail address to each allocation (one query for all of them).
async function attachEmails(allocations) {
  const ids = [...new Set(allocations.map((a) => idStr(a.studentId)))];
  if (ids.length === 0) return allocations;
  const { ObjectId } = require('mongodb');
  const users = await User.collection().find({ _id: { $in: ids.map((i) => new ObjectId(i)) } }).toArray();
  const emailById = new Map(users.map((u) => [idStr(u._id), u.email]));
  return allocations.map((a) => ({ ...a, email: emailById.get(idStr(a.studentId)) || 'N/A' }));
}

/**
 * Run the title allocation for ONE cohort (req.cohortId).
 * The allocation itself lives in services/titleAllocator.js (Gale-Shapley / deferred acceptance).
 */
const runAllocation = async (req, res) => {
  try {
    const cohortId = req.cohortId;

    // Get all data of this cohort
    const [preferences, approvedTitles, students, supervisors] = await Promise.all([
      Preference.getAll(cohortId),
      Title.getAllApproved(cohortId),
      User.getStudentsInCohort(cohortId),
      User.getSupervisorsInCohort(cohortId)
    ]);

    if (approvedTitles.length === 0) {
      return res.status(400).json({ message: 'No approved titles found' });
    }

    if (students.length === 0) {
      return res.status(400).json({ message: 'No students found' });
    }

    // Calculate total capacity and verify it matches student count
    const totalCapacity = supervisors.reduce((sum, supervisor) => sum + (supervisor.capacity || 0), 0);

    if (totalCapacity !== students.length) {
      return res.status(400).json({
        message: `Capacity mismatch: Total supervisor capacity (${totalCapacity}) does not match number of students (${students.length}). Please adjust supervisor capacities.`
      });
    }

    console.log(`Cohort ${cohortId}: ${students.length} students, capacity ${totalCapacity}, ${approvedTitles.length} approved titles`);

    // Everything is computed and validated BEFORE anything is stored, so a failed run never
    // wipes the previous allocation.
    const result = allocateTitles({ students, supervisors, titles: approvedTitles, preferences });

    await Allocation.replaceForCohort(cohortId, result.allocations);
    // Second markers were generated for the old allocation - they no longer apply.
    await SecondMarker.deleteByCohort(cohortId);

    // Generate response message
    let message = 'Allocation completed! ';
    const messages = [];

    if (result.allocations.length === students.length) {
      messages.push(`All ${students.length} students have been allocated.`);
    } else {
      messages.push(`${result.allocations.length} out of ${students.length} students allocated.`);
    }

    if (result.statistics.studentsUnmatched > 0) {
      messages.push(`${result.statistics.studentsUnmatched} students could not get any of their choices (all taken) and were given "To decide with supervisor".`);
    }

    const noPrefs = result.statistics.studentsAutoAllocated - result.statistics.studentsUnmatched;
    if (noPrefs > 0) {
      messages.push(`${noPrefs} students without preferences were automatically allocated with "To decide with supervisor" titles.`);
    }

    if (result.statistics.studentsWithReassignedSupervisor > 0) {
      messages.push(`${result.statistics.studentsWithReassignedSupervisor} students kept their title but were moved to a supervisor with free capacity.`);
    }

    if (result.statistics.studentsNeedingSupervisor > 0) {
      messages.push(`${result.statistics.studentsNeedingSupervisor} students need supervisor assignment.`);
    }

    if (result.capacityConflicts.length > 0) {
      messages.push(`${result.capacityConflicts.length} issues require admin attention.`);
    }

    message += messages.join(' ');

    const success = result.capacityConflicts.length === 0 && result.allocations.length === students.length;

    // Set allocation as completed only if fully successful
    if (success) {
      await SystemSettings.setAllocationCompleted(cohortId, true);
      await SystemSettings.setAllocationPublished(cohortId, false);
    }

    res.json({
      message: message,
      allocations: result.allocations.length,
      capacityConflicts: result.capacityConflicts,
      statistics: result.statistics,
      success
    });
  } catch (error) {
    console.error('Allocation error:', error);
    res.status(500).json({ message: 'Allocation failed: ' + error.message });
  }
};

const adminBatchUpdateSupervisors = async (req, res) => {
  try {
    const cohortId = req.cohortId;
    const { changes } = req.body;
    if (!changes || !Array.isArray(changes)) return res.status(400).json({ message: 'Invalid changes' });

    const settings = await SystemSettings.getSettings(cohortId);
    if (settings.allocationPublished) {
      return res.status(400).json({ message: 'Cannot edit after publishing. Unpublish first.' });
    }

    const supervisors = await User.getSupervisorsInCohort(cohortId);
    const allocations = await Allocation.getAll(cohortId);

    // Build capacity map (capacity = capacity in THIS cohort)
    const capacityMap = new Map();
    supervisors.forEach(s => capacityMap.set(s._id.toString(), { capacity: s.capacity || 0, current: 0 }));

    allocations.forEach(a => {
      if (a.supervisorId && capacityMap.has(a.supervisorId.toString())) {
        capacityMap.get(a.supervisorId.toString()).current++;
      }
    });

    // Validate and simulate changes
    for (const { allocationId, newSupervisorId } of changes) {
      const alloc = allocations.find(a => a._id.toString() === allocationId);
      if (!alloc) return res.status(400).json({ message: `Allocation ${allocationId} is not part of this cohort` });
      if (!capacityMap.has(idStr(newSupervisorId))) {
        return res.status(400).json({ message: `Supervisor ${newSupervisorId} is not a supervisor of this cohort` });
      }
      if (alloc.supervisorId && capacityMap.has(alloc.supervisorId.toString())) {
        capacityMap.get(alloc.supervisorId.toString()).current--;
      }
      capacityMap.get(idStr(newSupervisorId)).current++;
    }

    // Check capacity
    const overCapacity = [...capacityMap.entries()].filter(([_, v]) => v.current > v.capacity);
    if (overCapacity.length > 0) {
      return res.status(400).json({ message: 'Capacity exceeded for some supervisors', errors: overCapacity.map(([id, v]) => `${id}: ${v.current}/${v.capacity}`) });
    }

    // Apply changes
    for (const { allocationId, newSupervisorId } of changes) {
      const sup = supervisors.find(s => s._id.toString() === idStr(newSupervisorId));
      await Allocation.updateSupervisor(allocationId, sup._id, sup.name);
    }

    const secondMarkers = await SecondMarker.getByCohort(cohortId);
    res.json({
      message: 'Changes saved successfully',
      updatedCount: changes.length,
      secondMarkersNeedRegeneration: secondMarkers.length > 0 && changes.length > 0
    });
  } catch (err) {
    res.status(500).json({ message: 'Error saving changes: ' + err.message });
  }
};

const publishAllocations = async (req, res) => {
  try {
    await SystemSettings.setAllocationPublished(req.cohortId, true);

    res.json({
      message: 'Allocations published successfully! Students and supervisors can now view their allocations.',
      publishedAt: new Date()
    });
  } catch (error) {
    console.error('Error publishing allocations:', error);
    res.status(500).json({ message: 'Error publishing allocations: ' + error.message });
  }
};

const unpublishAllocations = async (req, res) => {
  try {
    await SystemSettings.setAllocationPublished(req.cohortId, false);

    res.json({
      message: 'Allocations unpublished successfully! Students and supervisors can no longer view allocations.',
      unpublishedAt: new Date()
    });
  } catch (error) {
    console.error('Error unpublishing allocations:', error);
    res.status(500).json({ message: 'Error unpublishing allocations: ' + error.message });
  }
};

const getAllocations = async (req, res) => {
  try {
    const user = req.user;
    let allocations;

    if (user.role === 'student') {
      const settings = await SystemSettings.getSettings(req.cohortId);
      if (!settings.allocationPublished) return res.json([]);

      allocations = await Allocation.findByStudent(user._id, user.cohortId);
      if (allocations) allocations = { ...allocations, email: user.email };
      return res.json(allocations || []);
    }

    if (user.role === 'supervisor') {
      allocations = await Allocation.findBySupervisor(user._id, req.cohortId || null);
      // only cohorts whose allocation has been published
      const cohortIds = [...new Set(allocations.map((a) => idStr(a.cohortId)))];
      const published = new Set();
      for (const cid of cohortIds) {
        if (cid && (await SystemSettings.getSettings(cid)).allocationPublished) published.add(cid);
      }
      allocations = allocations.filter((a) => published.has(idStr(a.cohortId)));
      return res.json(await attachEmails(allocations));
    }

    if (isAdminRole(user)) {
      // admin: selected cohort, or everything they are allowed to see
      const scope = req.cohortId || req.scopeCohortIds || null;
      allocations = await Allocation.getAll(scope);
      return res.json(await attachEmails(allocations));
    }

    res.json([]);
  } catch (error) {
    console.error('Get allocations error:', error);
    res.status(500).json({ message: 'Failed to get allocations' });
  }
};

// Allocation statistics for the selected cohort
const getAllocationStats = async (req, res) => {
  try {
    const cohortId = req.cohortId;
    const [allocations, students] = await Promise.all([
      Allocation.getAll(cohortId),
      User.getStudentsInCohort(cohortId)
    ]);

    const stats = {
      totalStudents: students.length,
      allocatedStudents: allocations.length,
      unallocatedStudents: Math.max(0, students.length - allocations.length),
      customTitles: allocations.filter(a => a.isCustomTitle).length
    };

    res.json(stats);
  } catch (error) {
    console.error('Get allocation stats error:', error);
    res.status(500).json({ message: 'Failed to get allocation statistics' });
  }
};

module.exports = {
  runAllocation,
  getAllocations,
  getAllocationStats,
  adminBatchUpdateSupervisors,
  publishAllocations,
  unpublishAllocations,
  attachEmails
};
