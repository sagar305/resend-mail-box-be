import { GridFSBucket, MongoClient } from 'mongodb';
import { config } from './config.js';
import { ApiError } from './lib/ApiError.js';

let client = null;
let database = null;
let lastError = null;

/**
 * Point the app at a database instance. `connectDb` calls this after dialing
 * MongoDB; tests call it directly with an in-memory stand-in.
 */
export function useDatabase(db) {
  database = db;
  lastError = null;
}

/** Whether the database is usable, and if not, why — for GET /api/status. */
export function getDbStatus() {
  if (database) return { connected: true, state: 'connected', reason: null };
  // No error yet means the first attempt is still in flight, which is different
  // from having tried and failed.
  if (!lastError) return { connected: false, state: 'connecting', reason: null };
  return {
    connected: false,
    state: 'error',
    reason: describeConnectionError(lastError) ?? lastError.message,
  };
}

export function getCollections() {
  if (!database) {
    // 503, not 500: the app is fine, its database is not — and that is temporary.
    throw new ApiError(503, 'Database unavailable. See GET /api/status.', 'database_unavailable');
  }
  return {
    drafts: database.collection('drafts'),
    readReceipts: database.collection('readReceipts'),
    // One document per scheduled email not yet handed to the sent log.
    scheduled: database.collection('scheduled'),
    // One document per UTC day holding the reserved-slot count. Separate from
    // `scheduled` so a slot can be claimed atomically before the send is made.
    scheduleCounters: database.collection('scheduleCounters'),
    bulkJobs: database.collection('bulkJobs'),
    bulkRecipients: database.collection('bulkRecipients'),
    // Every outgoing mail: sent, or held by us until its scheduled time.
    sentMail: database.collection('sentMail'),
    // Every message ingested from the SES inbound bucket.
    receivedMail: database.collection('receivedMail'),
    // Cross-instance mutexes for work that must not overlap (the daily dispatch).
    locks: database.collection('locks'),
  };
}

/**
 * Where attachments wait while their mail does.
 *
 * Used by bulk jobs as they drain, and by scheduled mail across the days between
 * being booked and being handed over. They cannot ride in the owning
 * document: 20 MB of files is ~27 MB base64 encoded, against Mongo's 16 MB
 * per-document ceiling — the same wall the drafts feature hits, which is why a
 * draft is saved without its attachments. GridFS chunks them instead, so a mail
 * interrupted by a redeploy still has its files days later.
 *
 * The bucket name is historical; it holds both kinds now.
 */
export function getAttachmentBucket() {
  if (!database) {
    throw new ApiError(503, 'Database unavailable. See GET /api/status.', 'database_unavailable');
  }
  return new GridFSBucket(database, { bucketName: 'bulkAttachments' });
}

/**
 * Turn a driver connection failure into one actionable line. The raw errors are
 * a hundred lines of topology dump, and the most common cause — Atlas refusing
 * a non-allowlisted IP — surfaces as a TLS alert that reads like a cert problem.
 */
export function describeConnectionError(error) {
  const text = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`;

  if (/tlsv1 alert internal error|TLSV1_ALERT_INTERNAL_ERROR/i.test(text)) {
    return [
      'MongoDB refused the TLS handshake.',
      "On Atlas this almost always means this server's IP is not in the cluster's",
      'IP Access List (Atlas → Network Access). Railway egress IPs are not static,',
      'so add 0.0.0.0/0 and rely on a strong database password.',
      'A paused M0 cluster gives the same error — check the cluster is running.',
    ].join('\n  ');
  }
  if (/bad auth|Authentication failed/i.test(text)) {
    return [
      'MongoDB rejected the credentials.',
      'Check the username and password in MONGO_URI. Percent-encode any',
      '@ : / ? or # in the password, or the URI parses wrongly.',
    ].join('\n  ');
  }
  if (/querySrv|ENOTFOUND|EAI_AGAIN/i.test(text)) {
    return 'MongoDB hostname could not be resolved. Check the cluster host in MONGO_URI.';
  }
  if (/timed out|MongoServerSelectionError/i.test(text)) {
    return [
      'MongoDB was unreachable before the timeout.',
      'Check the cluster is running and that the IP Access List allows this server.',
    ].join('\n  ');
  }
  return null;
}

export async function connectDb() {
  try {
    client = new MongoClient(config.mongoUri, {
      // Fail fast on a bad URI or blocked IP rather than hanging the boot.
      serverSelectionTimeoutMS: 10_000,
      // Capped deliberately: the driver's default of 100 is per node, so against
      // a three-node Atlas replica set one instance can hold 300 of the 500
      // connections an M0 cluster allows. See config.mongoMaxPoolSize.
      maxPoolSize: config.mongoMaxPoolSize,
      // Let the pool shrink back to nothing while nobody is using it, so an idle
      // instance stops holding connections it is not going to use.
      minPoolSize: 0,
      maxIdleTimeMS: config.mongoMaxIdleTimeMs,
    });
    await client.connect();
    useDatabase(client.db(config.mongoDbName));

    const {
      drafts, scheduled, bulkJobs, bulkRecipients, sentMail, receivedMail,
    } = getCollections();
    // Drafts are always listed most-recently-edited first.
    await drafts.createIndex({ updatedAt: -1 });
    // The Scheduled folder lists what is due soonest first, and both the ledger
    // and the daily dispatcher query by day and status.
    await scheduled.createIndex({ scheduledAt: 1 });
    await scheduled.createIndex({ status: 1, day: 1 });
    await bulkJobs.createIndex({ createdAt: -1 });
    // The dispatcher finds parked jobs by exactly this pair.
    await bulkJobs.createIndex({ status: 1, day: 1 });
    // The sender claims work with findOneAndUpdate on exactly this pair.
    await bulkRecipients.createIndex({ jobId: 1, status: 1 });
    // Both mail logs page newest first by this pair.
    await sentMail.createIndex({ created_at: -1, _id: -1 });
    await receivedMail.createIndex({ created_at: -1, _id: -1 });
    // The minute tick finds held mail that is due by exactly this pair.
    await sentMail.createIndex({ last_event: 1, scheduled_at: 1 });

    return database;
  } catch (error) {
    lastError = error;
    // Drop the failed client so the next attempt starts from a clean socket pool.
    await client?.close().catch(() => {});
    client = null;
    database = null;
    throw error;
  }
}

/**
 * Keep trying to connect, forever, logging the diagnosis on each failure.
 * The alternative — exiting on a failed connection — takes the whole process
 * down, so the reason is only visible in platform logs and a fix needs a
 * redeploy. This way /api/status can report the problem over HTTP and the app
 * recovers on its own once the database is reachable.
 */
export function connectDbWithRetry({ intervalMs = 10_000, onConnected } = {}) {
  const attempt = async () => {
    try {
      await connectDb();
      console.log(`MongoDB connected (database: ${config.mongoDbName})`);
      // Runs only on a real connection, and only once it exists — work that needs
      // the database must not fire on the attempts that failed. Its own failures
      // are contained here: the connection succeeded, and retrying it because a
      // post-connect task threw would drop a database that is working.
      try {
        await onConnected?.();
      } catch (hookError) {
        console.error(`Post-connect task failed: ${hookError.message}`);
      }
    } catch (error) {
      const hint = describeConnectionError(error);
      console.error('\nMongoDB connection failed. Serving 503s until it recovers.\n');
      if (hint) console.error(`  ${hint}\n`);
      console.error(`  Driver error: ${String(error?.message ?? error).split('\n')[0]}`);
      console.error(`  Retrying in ${intervalMs / 1000}s. Check GET /api/status.\n`);
      setTimeout(attempt, intervalMs);
    }
  };
  return attempt();
}

export async function closeDb() {
  if (client) {
    await client.close();
    client = null;
  }
  database = null;
}
