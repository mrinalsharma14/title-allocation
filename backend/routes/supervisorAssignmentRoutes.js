const express = require('express');
const { auth, authorize } = require('../middleware/auth');
const { resolveCohort, requireActiveCohort } = require('../middleware/scope');
const Allocation = require('../models/Allocation');
const SecondMarker = require('../models/SecondMarker');
const User = require('../models/User');

const router = express.Router();

const admin = [auth, authorize('admin', 'moduleAdmin'), resolveCohort()];

// Real-time supervisor capacity inside one cohort
const calculateSupervisorCapacity = async (cohortId) => {
    const supervisors = await User.getSupervisorsInCohort(cohortId); // capacity = capacity in this cohort
    const allocations = await Allocation.getAll(cohortId);
    const counts = new Map();
    allocations.forEach(a => {
        if (a.supervisorId) counts.set(a.supervisorId.toString(), (counts.get(a.supervisorId.toString()) || 0) + 1);
    });

    return supervisors.map(supervisor => {
        const current = counts.get(supervisor._id.toString()) || 0;
        const capacity = supervisor.capacity || 0;
        return { supervisor, current, capacity, remaining: capacity - current };
    });
};

// Get allocations needing supervisor assignment
router.get('/needs-supervisor', ...admin, async (req, res) => {
    try {
        const allocations = await Allocation.getNeedsSupervisor(req.cohortId);
        const supervisorCapacity = await calculateSupervisorCapacity(req.cohortId);

        res.json({
            allocations,
            supervisors: supervisorCapacity
        });
    } catch (error) {
        console.error('Error fetching allocations needing supervisor:', error);
        res.status(500).json({ message: 'Error fetching data' });
    }
});

// Assign supervisor to allocation
router.post('/:allocationId/assign-supervisor', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const cohortId = req.cohortId;
        const { allocationId } = req.params;
        const { supervisorId } = req.body;

        if (!supervisorId) {
            return res.status(400).json({ message: 'Supervisor ID is required' });
        }

        // The allocation must belong to the cohort being managed
        const allocationBeforeUpdate = await Allocation.findById(allocationId);
        if (!allocationBeforeUpdate || String(allocationBeforeUpdate.cohortId) !== String(cohortId)) {
            return res.status(404).json({ message: 'Allocation not found in this cohort' });
        }

        // Verify supervisor exists and belongs to the cohort
        const supervisor = await User.findById(supervisorId);
        if (!supervisor || supervisor.role !== 'supervisor' || !User.isInCohort(supervisor, cohortId)) {
            return res.status(400).json({ message: 'Invalid supervisor' });
        }

        // Check supervisor capacity with REAL-TIME data
        const supervisorAllocations = await Allocation.findBySupervisor(supervisorId, cohortId);
        const currentCount = supervisorAllocations ? supervisorAllocations.length : 0;
        const supervisorCapacity = User.capacityIn(supervisor, cohortId);

        if (currentCount >= supervisorCapacity) {
            return res.status(400).json({
                message: `Supervisor ${supervisor.name} has reached capacity (${currentCount}/${supervisorCapacity})`
            });
        }

        // Update allocation
        await Allocation.updateSupervisor(allocationId, supervisorId, supervisor.name);

        // Get updated allocation for response
        const updatedAllocation = await Allocation.findById(allocationId);
        const storedSecondMarkers = await SecondMarker.getByCohort(cohortId);

        res.json({
            message: 'Supervisor assigned successfully',
            supervisorName: supervisor.name,
            allocation: updatedAllocation,
            previousSupervisor: allocationBeforeUpdate.supervisorName,
            secondMarkersNeedRegeneration: storedSecondMarkers.length > 0
        });
    } catch (error) {
        console.error('Error assigning supervisor:', error);
        res.status(500).json({ message: 'Error assigning supervisor' });
    }
});

// Auto-assign supervisors to all pending allocations of the cohort
router.post('/auto-assign', ...admin, requireActiveCohort, async (req, res) => {
    try {
        const cohortId = req.cohortId;
        const allocations = await Allocation.getNeedsSupervisor(cohortId);
        const capacities = await calculateSupervisorCapacity(cohortId);

        let assignedCount = 0;
        const results = [];

        for (const allocation of allocations) {
            // Supervisor with the most remaining capacity (kept up to date in memory)
            const target = capacities
                .filter(c => c.remaining > 0)
                .sort((a, b) => b.remaining - a.remaining)[0];

            if (target) {
                await Allocation.updateSupervisor(allocation._id, target.supervisor._id, target.supervisor.name);
                target.current++;
                target.remaining--;
                assignedCount++;
                results.push({
                    student: allocation.studentName,
                    title: allocation.title,
                    supervisor: target.supervisor.name,
                    previousSupervisor: allocation.supervisorName
                });
            } else {
                results.push({
                    student: allocation.studentName,
                    title: allocation.title,
                    supervisor: 'No available supervisor',
                    error: 'No supervisor with remaining capacity found'
                });
            }
        }

        const storedSecondMarkers = await SecondMarker.getByCohort(cohortId);
        res.json({
            message: `Auto-assignment completed: ${assignedCount}/${allocations.length} allocations assigned`,
            assignedCount,
            totalNeeding: allocations.length,
            results,
            secondMarkersNeedRegeneration: storedSecondMarkers.length > 0 && assignedCount > 0
        });
    } catch (error) {
        console.error('Error in auto-assignment:', error);
        res.status(500).json({ message: 'Error during auto-assignment' });
    }
});

module.exports = router;
