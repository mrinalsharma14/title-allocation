const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

class Title {
  static collection() {
    return getDB().collection('titles');
  }

  static async create(titleData) {
    const title = {
      title: titleData.title,
      description: titleData.description,
      supervisorId: new ObjectId(titleData.supervisorId),
      supervisorName: titleData.supervisorName,
      cohortId: titleData.cohortId ? toId(titleData.cohortId) : null,
      status: 'pending', // pending, approved, rejected
      createdAt: new Date(),
      updatedAt: new Date()
    };

    const result = await this.collection().insertOne(title);
    return { ...title, _id: result.insertedId };
  }

  static async findBySupervisor(supervisorId, cohortId = null) {
    const filter = { supervisorId: new ObjectId(supervisorId) };
    if (cohortId) filter.cohortId = toId(cohortId);
    return await this.collection().find(filter).toArray();
  }

  static async getAllApproved(cohortId) {
    return await this.collection().find({ status: 'approved', cohortId: toId(cohortId) }).toArray();
  }

  /** All titles of one cohort, or of several cohorts when an array is given. */
  static async getAll(cohortIds) {
    if (!cohortIds) return await this.collection().find().toArray();
    const list = (Array.isArray(cohortIds) ? cohortIds : [cohortIds]).map(toId);
    return await this.collection().find({ cohortId: { $in: list } }).toArray();
  }

  static async updateStatus(titleId, status) {
    return await this.collection().updateOne(
      { _id: new ObjectId(titleId) },
      {
        $set: {
          status,
          updatedAt: new Date()
        }
      }
    );
  }

  static async update(titleId, updateData) {
    return await this.collection().updateOne(
      { _id: new ObjectId(titleId) },
      {
        $set: {
          ...updateData,
          updatedAt: new Date()
        }
      }
    );
  }

  static async delete(titleId) {
    return await this.collection().deleteOne({ _id: new ObjectId(titleId) });
  }

  static async findById(titleId) {
    if (!titleId || !ObjectId.isValid(titleId.toString())) return null;
    return await this.collection().findOne({ _id: new ObjectId(titleId) });
  }
}

module.exports = Title;
