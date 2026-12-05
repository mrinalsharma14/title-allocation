const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));
const optId = (id) => (id ? toId(id) : null);

// Turn the plain object produced by the allocator into the stored document.
const toDocument = (allocationData, cohortId) => ({
  studentId: toId(allocationData.studentId),
  cohortId: toId(cohortId || allocationData.cohortId),
  studentName: allocationData.studentName,
  studentUsername: allocationData.studentUsername,
  titleId: toId(allocationData.titleId),
  title: allocationData.title,
  supervisorId: optId(allocationData.supervisorId),
  supervisorName: allocationData.supervisorName || null,
  originalSupervisorId: optId(allocationData.originalSupervisorId),
  originalSupervisorName: allocationData.originalSupervisorName || null,
  supervisorReassigned: allocationData.supervisorReassigned || false,
  isCustomTitle: allocationData.isCustomTitle || false,
  isApprovedCustomTitle: allocationData.isApprovedCustomTitle || false,
  isAutoAllocated: allocationData.isAutoAllocated || false,
  isUnmatched: allocationData.isUnmatched || false,
  isPlaceholderTitle: allocationData.isPlaceholderTitle || false,
  note: allocationData.note || null,
  needsSupervisor: allocationData.needsSupervisor || false,
  isTop3: allocationData.isTop3 || false,
  preferenceRank: allocationData.preferenceRank || null,
  notified: allocationData.notified || false,
  allocatedAt: new Date(),
  // Live records take part in the "one student per title" rule. Records imported from an
  // archived year are kept exactly as they were (isLive:false) and are never checked against it.
  isLive: true
});

class Allocation {
  static collection() {
    return getDB().collection('allocations');
  }

  static async getNeedsSupervisor(cohortId) {
    return await this.collection().find({ needsSupervisor: true, cohortId: toId(cohortId) }).toArray();
  }

  static async updateSupervisor(allocationId, supervisorId, supervisorName) {
    return await this.collection().updateOne(
      { _id: new ObjectId(allocationId) },
      {
        $set: {
          supervisorId: new ObjectId(supervisorId),
          supervisorName: supervisorName,
          needsSupervisor: false,
          assignedAt: new Date()
        }
      }
    );
  }

  static async create(allocationData) {
    const allocation = toDocument(allocationData);
    const result = await this.collection().insertOne(allocation);
    return { ...allocation, _id: result.insertedId };
  }

  /**
   * Replace every allocation of ONE cohort with a new set. Other cohorts are never touched.
   * Called only after the new set has passed validation, so a failed run keeps the old results.
   */
  static async replaceForCohort(cohortId, allocations) {
    const docs = allocations.map((a) => toDocument(a, cohortId));
    await this.collection().deleteMany({ cohortId: toId(cohortId) });
    if (docs.length > 0) await this.collection().insertMany(docs);
    return docs.length;
  }

  // Add method to mark allocation as notified
  static async markAsNotified(allocationId) {
    return await this.collection().updateOne(
      { _id: new ObjectId(allocationId) },
      { $set: { notified: true, notifiedAt: new Date() } }
    );
  }

  static async findBySupervisorWithEmail(supervisorId, cohortId = null) {
    try {
      const match = { supervisorId: new ObjectId(supervisorId) };
      if (cohortId) match.cohortId = toId(cohortId);

      // Use aggregation to join with users collection
      const allocations = await this.collection().aggregate([
        { $match: match },
        {
          $lookup: {
            from: 'users',
            localField: 'studentId',
            foreignField: '_id',
            as: 'studentInfo'
          }
        },
        { $unwind: { path: '$studentInfo', preserveNullAndEmptyArrays: true } },
        {
          $project: {
            studentId: 1,
            cohortId: 1,
            studentName: 1,
            studentUsername: 1,
            email: '$studentInfo.email',
            titleId: 1,
            title: 1,
            supervisorId: 1,
            supervisorName: 1,
            originalSupervisorId: 1,
            originalSupervisorName: 1,
            isCustomTitle: 1,
            needsSupervisor: 1,
            isTop3: 1,
            preferenceRank: 1,
            notified: 1,
            allocatedAt: 1
          }
        }
      ]).toArray();

      return allocations;
    } catch (error) {
      console.error('Error finding allocations with email:', error);
      throw error;
    }
  }

  // Add method to get unread notifications for student
  static async getUnreadNotifications(studentId) {
    return await this.collection().find({
      studentId: new ObjectId(studentId),
      notified: false
    }).toArray();
  }

  static async findById(allocationId) {
    if (!allocationId || !ObjectId.isValid(allocationId.toString())) return null;
    return await this.collection().findOne({ _id: new ObjectId(allocationId) });
  }

  static async findByStudent(studentId, cohortId = null) {
    const filter = { studentId: new ObjectId(studentId) };
    if (cohortId) filter.cohortId = toId(cohortId);
    return await this.collection().findOne(filter);
  }

  static async findBySupervisor(supervisorId, cohortId = null) {
    const filter = { supervisorId: new ObjectId(supervisorId) };
    if (cohortId) filter.cohortId = toId(cohortId);
    return await this.collection().find(filter).toArray();
  }

  /** All allocations of one cohort (or of several cohorts when an array is given). */
  static async getAll(cohortIds) {
    try {
      if (!cohortIds) return await this.collection().find().toArray();
      const list = (Array.isArray(cohortIds) ? cohortIds : [cohortIds]).map(toId);
      return await this.collection().find({ cohortId: { $in: list } }).toArray();
    } catch (error) {
      console.error('Error getting all allocations:', error);
      throw error;
    }
  }

  static async deleteByCohort(cohortId) {
    return await this.collection().deleteMany({ cohortId: toId(cohortId) });
  }

  static async isTitleAllocated(titleId, cohortId) {
    const filter = { titleId: new ObjectId(titleId) };
    if (cohortId) filter.cohortId = toId(cohortId);
    const allocation = await this.collection().findOne(filter);
    return !!allocation;
  }
}

module.exports = Allocation;
