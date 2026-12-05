const { MongoClient } = require('mongodb');

let db = null;

// Create an index but never stop the server from starting because of existing (legacy) data.
const safeIndex = async (collection, spec, options = {}) => {
  try {
    await db.collection(collection).createIndex(spec, options);
  } catch (error) {
    console.warn(
      `Index on ${collection} ${JSON.stringify(spec)} was NOT created: ${error.message}. ` +
        'Run backend/scripts/migrateToCohorts.js and clean duplicates, then restart.'
    );
  }
};

// Replace an index that an earlier version created with a different definition.
const replaceIndex = async (collection, oldName, spec, options = {}) => {
  try {
    const existing = await db.collection(collection).indexes();
    if (existing.some((i) => i.name === oldName)) await db.collection(collection).dropIndex(oldName);
  } catch (error) {
    console.warn(`Could not drop old index ${collection}.${oldName}: ${error.message}`);
  }
  await safeIndex(collection, spec, options);
};

const connectDB = async () => {
  try {
    // Validate environment variables
    if (!process.env.MONGODB_URI) {
      throw new Error('MONGODB_URI is not defined in environment variables');
    }

    const client = new MongoClient(process.env.MONGODB_URI, {
      // Connection options for better security and performance
      maxPoolSize: 10,
      minPoolSize: 5,
      maxIdleTimeMS: 30000,
      serverSelectionTimeoutMS: 5000,
      socketTimeoutMS: 45000,
      retryWrites: true,
      retryReads: true,
    });

    await client.connect();

    // Use database name from environment or default
    const dbName = process.env.DB_NAME || 'title_allocation';
    db = client.db(dbName);

    console.log('MongoDB Connected successfully');

    // Create indexes
    await safeIndex('users', { username: 1 }, { unique: true });
    await safeIndex('users', { cohortId: 1 });
    await safeIndex('users', { 'cohorts.cohortId': 1 });
    await safeIndex('titles', { supervisorId: 1 });
    await safeIndex('titles', { cohortId: 1 });
    // One preference / allocation per student PER COHORT (a student who re-sits the module
    // appears again in a later cohort; the archived record stays untouched).
    await replaceIndex('preferences', 'studentId_1', { cohortId: 1, studentId: 1 }, { unique: true });
    await safeIndex('preferences', { cohortId: 1 });
    await replaceIndex('allocations', 'studentId_1', { cohortId: 1, studentId: 1 }, { unique: true });
    // A title can only ever be allocated to one student in a cohort. This makes the database
    // itself refuse the "same title to two students" bug, whatever the application code does.
    // Archived (imported) records have isLive:false, so last year's duplicates never block it.
    await replaceIndex('allocations', 'cohortId_1_titleId_1', { cohortId: 1, titleId: 1 },
      { unique: true, name: 'live_title_per_cohort', partialFilterExpression: { isLive: true } });
    await safeIndex('modules', { code: 1 }, { unique: true });
    await safeIndex('cohorts', { moduleId: 1, name: 1 }, { unique: true });
    await safeIndex('systemsettings', { cohortId: 1 });
    // One second marker per dissertation.
    await safeIndex('secondmarkers', { cohortId: 1, studentId: 1 }, { unique: true });

    return db;
  } catch (error) {
    console.error('Database connection error:', error.message);

    // Not exposing database errors in production
    if (process.env.NODE_ENV === 'production') {
      throw new Error('Database connection failed');
    } else {
      throw error;
    }
  }
};

const getDB = () => {
  if (!db) {
    throw new Error('Database not initialized. Call connectDB first.');
  }
  return db;
};

// Lets automated tests plug in an in-memory database.
const setDB = (database) => {
  db = database;
};

module.exports = { connectDB, getDB, setDB };
