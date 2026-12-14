import {
  CopyObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { config } from '../config.js';

/*
 * S3 holds everything about a mail that can be large: bodies, attachments, and
 * the raw MIME that SES writes for each received message.
 *
 * Mongo keeps only the small envelope (who, when, subject, state), because a
 * body with embedded images or twenty megabytes of attachments would blow past
 * its sixteen megabyte document limit.
 *
 * Layout inside MAIL_BUCKET:
 *   <INBOUND_PREFIX>…            raw mail written by the SES receipt rule
 *   processed/<name>             the same raw mail, moved once it is ingested
 *   mail/<id>/body.html|txt      bodies of sent and received mail
 *   mail/<id>/att/<attId>        attachments and inline parts
 */

const s3 = new S3Client({ region: config.aws.region });
const Bucket = config.aws.bucket;

export function bodyKey(id, kind) {
  return `mail/${id}/body.${kind === 'html' ? 'html' : 'txt'}`;
}

export function attachmentKey(id, attachmentId) {
  return `mail/${id}/att/${attachmentId}`;
}

export async function putObject(Key, Body, ContentType) {
  await s3.send(new PutObjectCommand({
    Bucket,
    Key,
    Body,
    ...(ContentType ? { ContentType } : {}),
  }));
}

/** Reads an object into memory. Null when it does not exist. */
export async function getObjectBuffer(Key) {
  try {
    const result = await s3.send(new GetObjectCommand({ Bucket, Key }));
    return Buffer.from(await result.Body.transformToByteArray());
  } catch (error) {
    if (error?.name === 'NoSuchKey' || error?.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

export async function getObjectText(Key) {
  const buffer = await getObjectBuffer(Key);
  return buffer ? buffer.toString('utf8') : null;
}

/** Best effort: a leftover object costs a fraction of a cent, a failed send does not. */
export async function deleteObject(Key) {
  try {
    await s3.send(new DeleteObjectCommand({ Bucket, Key }));
  } catch (error) {
    console.error(`Could not delete s3://${Bucket}/${Key}: ${error.message}`);
  }
}

export async function moveObject(fromKey, toKey) {
  await s3.send(new CopyObjectCommand({
    Bucket,
    Key: toKey,
    CopySource: `${Bucket}/${fromKey.split('/').map(encodeURIComponent).join('/')}`,
  }));
  await deleteObject(fromKey);
}

export async function listObjects(Prefix, MaxKeys = 25) {
  const result = await s3.send(new ListObjectsV2Command({ Bucket, Prefix, MaxKeys }));
  return (result.Contents || []).filter((item) => !item.Key.endsWith('/'));
}

/**
 * A short-lived link the browser downloads from directly, so files never pass
 * through this API (or Vercel's 4.5 MB response cap).
 */
export async function signedDownloadUrl(Key, filename, contentType, expiresIn = 300) {
  const safeName = String(filename || 'attachment').replace(/["\r\n]/g, '');
  const url = await getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket,
      Key,
      ResponseContentDisposition: `attachment; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
      ...(contentType ? { ResponseContentType: contentType } : {}),
    }),
    { expiresIn },
  );
  return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
}
