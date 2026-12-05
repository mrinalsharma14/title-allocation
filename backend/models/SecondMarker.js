const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

/**
 * Stored second-marker allocation: one document per dissertation (student).
 * A unique index on (cohortId, studentId) means the database itself refuses to give one
 * dissertation two second markers.
 */
class SecondMarker {
  static collection() {
    return getDB().collection('secondmarkers');
  }

  static async getByCohort(cohortId) {
    return await this.collection().find({ cohortId: toId(cohortId) }).toArray();
  }

  static async replaceForCohort(cohortId, assignments, meta = {}) {
    const generationId = new ObjectId();
    const generatedAt = new Date();
    const docs = assignments.map((a) => ({
      cohortId: toId(cohortId),
      studentId: toId(a.studentId),
      studentUsername: a.studentUsername,
      studentName: a.studentName,
      title: a.title,
      supervisorId: toId(a.supervisorId),
      supervisorName: a.supervisorName,
      secondMarkerId: toId(a.secondMarkerId),
      secondMarkerName: a.secondMarkerName,
      generationId,
      generatedAt,
      generatedBy: meta.generatedBy ? toId(meta.generatedBy) : null,
      seed: meta.seed || 0
    }));
    await this.collection().deleteMany({ cohortId: toId(cohortId) });
    if (docs.length > 0) await this.collection().insertMany(docs);
    return { count: docs.length, generationId, generatedAt };
  }

  static async deleteByCohort(cohortId) {
    return await this.collection().deleteMany({ cohortId: toId(cohortId) });
  }
}

module.exports = SecondMarker;
