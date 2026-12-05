const Allocation = require('../models/Allocation');
const SecondMarker = require('../models/SecondMarker');
const User = require('../models/User');
const {
  allocateSecondMarkers,
  validateSecondMarkers,
  buildStatistics,
  SecondMarkerError
} = require('../services/secondMarkerAllocator');

/**
 * Second markers are allocated per cohort (req.cohortId) and STORED, so the result is stable,
 * can be checked against the current allocation at any time, and can be regenerated on demand.
 */

const supervisedOnly = (allocations) => allocations.filter((a) => a.supervisorId);

// Shared by "assign" and "regenerate"
async function generate(req, res, seed) {
  try {
    const cohortId = req.cohortId;
    const allocations = await Allocation.getAll(cohortId);

    if (allocations.length === 0) {
      return res.status(400).json({
        message: 'No allocations found for this cohort. Run allocation process first.'
      });
    }

    // Throws SecondMarkerError (with a clear explanation) when the rules cannot be met, e.g. a
    // dissertation has no supervisor yet or one academic supervises more than half the cohort.
    const results = allocateSecondMarkers({ allocations, seed });

    const saved = await SecondMarker.replaceForCohort(cohortId, results.assignments, {
      generatedBy: req.user._id,
      seed
    });

    res.json({
      message: seed === 0 ? 'Second markers assigned successfully' : 'Second markers regenerated successfully',
      assignments: results.assignments,
      statistics: results.statistics,
      generatedAt: saved.generatedAt,
      warnings: null
    });
  } catch (error) {
    if (error instanceof SecondMarkerError) {
      return res.status(400).json({ message: error.message, code: error.code, details: error.details });
    }
    console.error('Error assigning second markers:', error);
    res.status(500).json({
      message: 'Error assigning second markers: ' + error.message,
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
}

// POST /assign  - standard (deterministic) allocation. Body { reshuffle: true } = regenerate.
const assignSecondMarkers = async (req, res) => {
  const reshuffle = !!(req.body && req.body.reshuffle);
  const seed = reshuffle ? randomSeed() : 0;
  return generate(req, res, seed);
};

// POST /regenerate - a fresh valid allocation (rule 8). Optional body { seed } for repeatability.
const regenerateSecondMarkers = async (req, res) => {
  const given = req.body && Number.isInteger(req.body.seed) && req.body.seed !== 0 ? req.body.seed : null;
  return generate(req, res, given || randomSeed());
};

function randomSeed() {
  return 1 + Math.floor(Math.random() * 2147483646);
}

// GET /assignments - the stored allocation (same row shape as before)
const getSecondMarkerAssignments = async (req, res) => {
  try {
    const rows = await SecondMarker.getByCohort(req.cohortId);
    res.json(
      rows.map((r) => ({
        studentId: r.studentId,
        studentUsername: r.studentUsername,
        studentName: r.studentName,
        title: r.title,
        supervisorId: r.supervisorId,
        supervisorName: r.supervisorName,
        secondMarkerId: r.secondMarkerId,
        secondMarkerName: r.secondMarkerName
      }))
    );
  } catch (error) {
    console.error('Error fetching second marker assignments:', error);
    res.status(500).json({
      message: 'Error fetching second marker assignments',
      details: process.env.NODE_ENV === 'development' ? error.stack : undefined
    });
  }
};

/**
 * GET /status - is the stored allocation still valid for the CURRENT supervision?
 * (e.g. an administrator changed a supervisor after the second markers were generated.)
 */
const getSecondMarkerStatus = async (req, res) => {
  try {
    const [allocations, rows] = await Promise.all([Allocation.getAll(req.cohortId), SecondMarker.getByCohort(req.cohortId)]);

    if (rows.length === 0) {
      return res.json({ exists: false, isValid: false, needsRegeneration: allocations.length > 0, violations: [], statistics: null });
    }

    // Rows imported from an archived year are a historical record: they are shown as they were
    // and are never re-checked against today's rules.
    if (rows.every((r) => r.isHistorical)) {
      return res.json({ exists: true, isValid: true, imported: true, needsRegeneration: false, generatedAt: rows[0].generatedAt, violations: [], statistics: null });
    }

    const violations = validateSecondMarkers({ allocations, assignments: rows });
    const assignments = rows.map((r) => ({
      studentId: r.studentId,
      supervisorId: r.supervisorId,
      secondMarkerId: r.secondMarkerId
    }));
    const statistics = buildStatistics(
      supervisedOnly(allocations),
      assignments
    );

    res.json({
      exists: true,
      isValid: violations.length === 0,
      needsRegeneration: violations.length > 0,
      generatedAt: rows[0].generatedAt,
      violations,
      statistics
    });
  } catch (error) {
    console.error('Error checking second marker status:', error);
    res.status(500).json({ message: 'Error checking second marker status: ' + error.message });
  }
};

/**
 * Compatibility wrapper so older code that did
 *     new SecondMarkerAssignment(allocations, supervisors).assignSecondMarkers()
 * keeps working. It uses the new allocator.
 */
class SecondMarkerAssignment {
  constructor(allocations, supervisors) {
    this.allocations = allocations;
    this.supervisors = supervisors;
  }

  assignSecondMarkers(seed = 0) {
    return allocateSecondMarkers({ allocations: this.allocations, seed });
  }
}

module.exports = {
  assignSecondMarkers,
  regenerateSecondMarkers,
  getSecondMarkerAssignments,
  getSecondMarkerStatus,
  SecondMarkerAssignment
};
