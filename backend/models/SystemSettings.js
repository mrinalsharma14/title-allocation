const { getDB } = require('../config/database');
const { ObjectId } = require('mongodb');

const toId = (id) => (id instanceof ObjectId ? id : new ObjectId(id));

/**
 * Settings (deadlines, "allocation completed", "allocation published") now belong to ONE cohort,
 * so closing the deadline or publishing results for one cohort never affects another.
 * Every method takes the cohortId as its first argument.
 */
class SystemSettings {
    static collection() {
        return getDB().collection('systemsettings');
    }

    static async getSettings(cohortId) {
        const filter = { cohortId: toId(cohortId) };
        let settings = await this.collection().findOne(filter);
        if (!settings) {
            // Initialize with default settings
            settings = {
                cohortId: toId(cohortId),
                preferenceDeadline: null,
                allocationCompleted: false,
                allocationPublished: false,
                createdAt: new Date(),
                updatedAt: new Date()
            };
            await this.collection().insertOne(settings);
        }
        return settings;
    }

    static async _set(cohortId, fields) {
        return await this.collection().updateOne(
            { cohortId: toId(cohortId) },
            { $set: { ...fields, updatedAt: new Date() }, $setOnInsert: { createdAt: new Date() } },
            { upsert: true }
        );
    }

    static async updatePreferenceDeadline(cohortId, deadline) {
        return await this._set(cohortId, { preferenceDeadline: new Date(deadline) });
    }

    // ---- "Preferences open from": before this moment students can browse titles but not choose.
    // No date set = closed (an admin must open the window on purpose).
    static async updatePreferenceOpenAt(cohortId, opensAt) {
        return await this._set(cohortId, { preferenceOpenAt: opensAt ? new Date(opensAt) : null });
    }

    static async hasPreferencesOpened(cohortId) {
        const settings = await this.getSettings(cohortId);
        if (!settings.preferenceOpenAt) return false;
        return new Date() >= new Date(settings.preferenceOpenAt);
    }

    static async setAllocationCompleted(cohortId, completed) {
        return await this._set(cohortId, { allocationCompleted: completed });
    }

    static async isBeforeDeadline(cohortId) {
        const settings = await this.getSettings(cohortId);
        if (!settings.preferenceDeadline) {
            return true; // No deadline set, always allow
        }
        return new Date() < new Date(settings.preferenceDeadline);
    }

    static async updateTitleSubmissionDeadline(cohortId, deadline) {
        return await this._set(cohortId, { titleSubmissionDeadline: new Date(deadline) });
    }

    static async isBeforeTitleSubmissionDeadline(cohortId) {
        const settings = await this.getSettings(cohortId);
        if (!settings.titleSubmissionDeadline) {
            return true; // No deadline set, always allow
        }
        return new Date() < new Date(settings.titleSubmissionDeadline);
    }

    static async isAllocationCompleted(cohortId) {
        const settings = await this.getSettings(cohortId);
        return settings.allocationCompleted || false;
    }

    static async setAllocationPublished(cohortId, published) {
        return await this._set(cohortId, {
            allocationPublished: published,
            publishedAt: published ? new Date() : null
        });
    }

    static async isAllocationPublished(cohortId) {
        const settings = await this.getSettings(cohortId);
        return settings.allocationPublished || false;
    }
}

module.exports = SystemSettings;
