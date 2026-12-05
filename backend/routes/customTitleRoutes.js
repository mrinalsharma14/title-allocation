const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const Preference = require('../models/Preference');
const User = require('../models/User');
const Allocation = require('../models/Allocation');

const router = express.Router();

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

// The student must belong to the cohort the admin is working in
async function preferenceInCohort(studentId, cohortId) {
    const pref = await Preference.findByStudent(studentId, cohortId);
    return pref && String(pref.cohortId) === String(cohortId) ? pref : null;
}

// Get all custom titles with status (selected cohort)
router.get('/', ...admin, async (req, res) => {
    try {
        const cohortId = req.cohortId;
        const preferences = await Preference.getAll(cohortId);
        const students = await User.getStudentsInCohort(cohortId);
        const supervisors = await User.getSupervisorsInCohort(cohortId);

        const customTitles = preferences
            .filter(pref => pref.customTitle && pref.customTitle.title)
            .map(pref => {
                const student = students.find(s => s._id.toString() === pref.studentId.toString());
                const approvedSupervisor = pref.customTitle.approvedSupervisorId ?
                    supervisors.find(s => s._id.toString() === pref.customTitle.approvedSupervisorId.toString()) : null;

                return {
                    studentId: pref.studentId,
                    studentName: student ? student.name : 'Unknown',
                    studentUsername: student ? student.username : 'Unknown',
                    customTitle: pref.customTitle.title,
                    preferredSupervisor: pref.customTitle.supervisorName,
                    preferredSupervisorUsername: pref.customTitle.supervisorUsername,
                    status: pref.customTitle.status || 'pending',
                    approvedSupervisorId: pref.customTitle.approvedSupervisorId,
                    approvedSupervisorName: approvedSupervisor ? approvedSupervisor.name : null,
                    rejectedReason: pref.customTitle.rejectedReason,
                    submittedAt: pref.submittedAt,
                    approvedAt: pref.customTitle.approvedAt
                };
            });

        res.json(customTitles);
    } catch (error) {
        console.error('Error fetching custom titles:', error);
        res.status(500).json({ message: 'Error fetching custom titles' });
    }
});

// Approve custom title - WITH CAPACITY CHECK (capacity of the supervisor in THIS cohort)
router.post('/:studentId/approve', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const cohortId = req.cohortId;
        const { studentId } = req.params;
        const { supervisorId } = req.body;

        if (!supervisorId) {
            return res.status(400).json({ message: 'Supervisor ID is required' });
        }

        if (!(await preferenceInCohort(studentId, cohortId))) {
            return res.status(404).json({ message: 'Student preference not found in this cohort' });
        }

        // Verify supervisor exists and belongs to the cohort
        const supervisor = await User.findById(supervisorId);
        if (!supervisor || supervisor.role !== 'supervisor' || !User.isInCohort(supervisor, cohortId)) {
            return res.status(400).json({ message: 'Invalid supervisor' });
        }

        // Check supervisor current allocation count
        const currentAllocations = await Allocation.findBySupervisor(supervisorId, cohortId);
        const currentCount = currentAllocations ? currentAllocations.length : 0;
        const supervisorCapacity = User.capacityIn(supervisor, cohortId);

        // If supervisor is at capacity, return error with current allocation info
        if (currentCount >= supervisorCapacity) {
            const allocationDetails = currentAllocations ? currentAllocations.map(a => ({
                studentName: a.studentName,
                studentId: a.studentUsername,
                title: a.title,
                isCustomTitle: a.isCustomTitle
            })) : [];

            return res.status(400).json({
                message: `Supervisor ${supervisor.name} has reached capacity (${currentCount}/${supervisorCapacity})`,
                supervisorName: supervisor.name,
                currentCount,
                capacity: supervisorCapacity,
                currentAllocations: allocationDetails,
                needsDecision: true
            });
        }

        // If supervisor has capacity, approve normally
        await Preference.updateCustomTitleStatus(studentId, 'approved', supervisorId, null, req.cohortId);

        res.json({
            message: 'Custom title approved successfully',
            supervisorName: supervisor.name,
            currentCount: currentCount + 1,
            capacity: supervisorCapacity
        });
    } catch (error) {
        console.error('Error approving custom title:', error);
        res.status(500).json({ message: 'Error approving custom title' });
    }
});

// Reject custom title
router.post('/:studentId/reject', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const { studentId } = req.params;
        const { reason } = req.body;

        if (!(await preferenceInCohort(studentId, req.cohortId))) {
            return res.status(404).json({ message: 'Student preference not found in this cohort' });
        }

        await Preference.updateCustomTitleStatus(studentId, 'rejected', null, reason || 'No reason provided', req.cohortId);

        res.json({ message: 'Custom title rejected successfully' });
    } catch (error) {
        console.error('Error rejecting custom title:', error);
        res.status(500).json({ message: 'Error rejecting custom title' });
    }
});

module.exports = router;
