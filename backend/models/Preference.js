const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

// Filter for one student's preference. A student who re-sits a module has one preference per
// cohort, so callers pass the cohort whenever they know it.
const studentFilter = (studentId, cohortId) => {
  const f = { studentId: new ObjectId(studentId) };
  if (cohortId) f.cohortId = toId(cohortId);
  return f;
};

const normalisePreferences = (prefs) =>
  prefs.map((pref) => ({
    titleId: toId(pref.titleId),
    rank: Number(pref.rank),
    title: pref.title,
    supervisorName: pref.supervisorName
  }));

class Preference {
  static collection() {
    return getDB().collection('preferences');
  }

  static async create(preferenceData) {
    const now = new Date();
    const preference = {
      studentId: new ObjectId(preferenceData.studentId),
      cohortId: preferenceData.cohortId ? toId(preferenceData.cohortId) : null,
      preferences: normalisePreferences(preferenceData.preferences),
      customTitle: preferenceData.customTitle ? {
        title: preferenceData.customTitle.title,
        supervisorName: preferenceData.customTitle.supervisorName,
        supervisorUsername: preferenceData.customTitle.supervisorUsername,
        status: 'pending', // pending, approved, rejected
        approvedSupervisorId: null,
        approvedAt: null,
        rejectedReason: null
      } : null,
      submittedAt: now,
      // "First come, first served" is decided by this timestamp. It moves whenever the STUDENT
      // saves their preferences again - an administrator approving a custom title does not touch it.
      lastSubmittedAt: now,
      updatedAt: now
    };

    const result = await this.collection().insertOne(preference);
    return { ...preference, _id: result.insertedId };
  }

  static async findByStudent(studentId, cohortId = null) {
    return await this.collection().findOne(studentFilter(studentId, cohortId));
  }

  /** All preference documents of one cohort (or of several cohorts when an array is given). */
  static async getAll(cohortIds) {
    if (!cohortIds) return await this.collection().find().toArray();
    const list = (Array.isArray(cohortIds) ? cohortIds : [cohortIds]).map(toId);
    return await this.collection().find({ cohortId: { $in: list } }).toArray();
  }

  /** Called when a student saves their preferences again. Stamps the first-come-first-served time. */
  static async resubmit(studentId, { cohortId, preferences, customTitle }) {
    const now = new Date();
    return await this.collection().updateOne(
      studentFilter(studentId, cohortId),
      {
        $set: {
          cohortId: cohortId ? toId(cohortId) : null,
          preferences: normalisePreferences(preferences),
          customTitle: customTitle || null,
          lastSubmittedAt: now,
          updatedAt: now
        }
      }
    );
  }

  static async update(studentId, updateData, cohortId = null) {
    return await this.collection().updateOne(
      studentFilter(studentId, cohortId),
      {
        $set: {
          ...updateData,
          updatedAt: new Date()
        }
      }
    );
  }

  static async updateCustomTitleStatus(studentId, status, approvedSupervisorId = null, rejectedReason = null, cohortId = null) {
    const updateData = {
      'customTitle.status': status,
      'customTitle.updatedAt': new Date()
      // NOTE: deliberately does not touch lastSubmittedAt - this is an admin action
    };

    if (status === 'approved' && approvedSupervisorId) {
      updateData['customTitle.approvedSupervisorId'] = new ObjectId(approvedSupervisorId);
      updateData['customTitle.approvedAt'] = new Date();
    }

    if (status === 'rejected' && rejectedReason) {
      updateData['customTitle.rejectedReason'] = rejectedReason;
    }

    return await this.collection().updateOne(
      studentFilter(studentId, cohortId),
      { $set: updateData }
    );
  }

  static async getByCustomTitleStatus(status, cohortId) {
    const filter = { 'customTitle.status': status };
    if (cohortId) filter.cohortId = toId(cohortId);
    return await this.collection().find(filter).toArray();
  }

  static async deleteByStudent(studentId, cohortId = null) {
    return await this.collection().deleteOne(studentFilter(studentId, cohortId));
  }
}

module.exports = Preference;
