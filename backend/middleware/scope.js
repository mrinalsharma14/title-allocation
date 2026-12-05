const { ObjectId } = require('mongodb');
const Cohort = require('../models/Cohort');

/**
 * Cohort scope
 * ------------
 * Every piece of allocation data (titles, preferences, allocations, settings, second markers)
 * belongs to one cohort, and every cohort belongs to one module.
 *
 *   system administrator ('admin')  - every module and cohort
 *   module administrator            - only cohorts of the modules assigned to them (user.moduleIds)
 *   supervisor                      - only cohorts they are a member of (user.cohorts)
 *   student                         - only their own cohort (user.cohortId), never selectable
 *
 * The client says which cohort it is working on with the header  X-Cohort-Id  (or ?cohortId= /
 * a cohortId body field). Access is ALWAYS checked here against the logged-in user, so a module
 * administrator cannot reach another module by changing the header.
 */

const requestedCohortId = (req) =>
  req.cohortIdOverride || // set by routes that carry the cohort in the URL (e.g. /cohorts/:id/summary)
  req.header('x-cohort-id') ||
  (req.query && req.query.cohortId) ||
  (req.body && req.body.cohortId) ||
  null;

/** Cohort documents the user may work in. */
async function accessibleCohorts(user) {
  if (user.role === 'admin') return await Cohort.getAll();
  if (user.role === 'moduleAdmin') return await Cohort.getByModuleIds(user.moduleIds || []);
  if (user.role === 'supervisor') return await Cohort.getByIds((user.cohorts || []).map((c) => c.cohortId));
  if (user.role === 'student') return user.cohortId ? await Cohort.getByIds([user.cohortId]) : [];
  return [];
}

function canAccessCohort(user, cohort) {
  if (!user || !cohort) return false;
  if (user.role === 'admin') return true;
  if (user.role === 'moduleAdmin') {
    return (user.moduleIds || []).some((m) => m.toString() === cohort.moduleId.toString());
  }
  if (user.role === 'supervisor') {
    return (user.cohorts || []).some((c) => c.cohortId.toString() === cohort._id.toString());
  }
  if (user.role === 'student') {
    return !!user.cohortId && user.cohortId.toString() === cohort._id.toString();
  }
  return false;
}

/**
 * Express middleware (use after `auth`). Sets:
 *   req.cohort, req.cohortId   the selected cohort (when there is one)
 *   req.scopeCohortIds         ids the user may see when NO single cohort is selected
 *                              (null = unrestricted, i.e. system administrator)
 *
 * required: true  -> answers 400 COHORT_REQUIRED when no single cohort can be determined
 */
const resolveCohort = ({ required = true } = {}) => async (req, res, next) => {
  try {
    const user = req.user;
    let requested = requestedCohortId(req);

    if (user.role === 'student') {
      if (!user.cohortId) {
        return res.status(403).json({ message: 'You have not been placed in a cohort yet. Please contact your module administrator.' });
      }
      requested = user.cohortId.toString(); // students cannot pick a cohort
    }

    if (!requested) {
      const list = await accessibleCohorts(user);
      if (list.length === 1) {
        requested = list[0]._id.toString(); // only one possibility - use it
      } else if (required) {
        return res.status(400).json({ message: 'Please select a cohort first', code: 'COHORT_REQUIRED' });
      } else {
        req.scopeCohortIds = user.role === 'admin' ? null : list.map((c) => c._id);
        return next();
      }
    }

    if (!ObjectId.isValid(requested)) {
      return res.status(400).json({ message: 'Invalid cohort id' });
    }
    const cohort = await Cohort.findById(requested);
    if (!cohort) return res.status(404).json({ message: 'Cohort not found' });
    if (!canAccessCohort(user, cohort)) {
      return res.status(403).json({ message: 'You do not have access to this cohort' });
    }

    req.cohort = cohort;
    req.cohortId = cohort._id;
    req.scopeCohortIds = [cohort._id];
    next();
  } catch (error) {
    console.error('Cohort scope error:', error);
    res.status(500).json({ message: 'Error resolving cohort' });
  }
};

/** For routes that act on one record (title, allocation...): is its cohort one this user may use? */
async function assertCohortAccess(user, cohortId) {
  if (!cohortId) return user.role === 'admin'; // legacy rows without a cohort: system administrator only
  const cohort = await Cohort.findById(cohortId);
  return canAccessCohort(user, cohort);
}

/** Refuse to change a cohort that has been archived. */
const requireActiveCohort = (req, res, next) => {
  if (req.cohort && req.cohort.status === 'archived') {
    return res.status(400).json({ message: 'This cohort is archived and can no longer be changed' });
  }
  next();
};

/** For routes that act on one record: false when that record's cohort is archived (read-only). */
async function isCohortWritable(cohortId) {
  if (!cohortId) return true;
  const cohort = await Cohort.findById(cohortId);
  return !cohort || cohort.status !== 'archived';
}
const ARCHIVED_MESSAGE = 'This cohort is archived and can no longer be changed';

module.exports = { resolveCohort, accessibleCohorts, canAccessCohort, assertCohortAccess, requireActiveCohort, isCohortWritable, ARCHIVED_MESSAGE };
