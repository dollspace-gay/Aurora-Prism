/**
 * AT Protocol Video Upload, Multipart Assembly & FFmpeg Transcoding Service
 *
 * Implements all 8 @atproto/api@0.34.3 app.bsky.video.* endpoints:
 * - GET  /xrpc/app.bsky.video.getUploadLimits
 * - GET  /xrpc/app.bsky.video.getJobStatus
 * - POST /xrpc/app.bsky.video.uploadVideo
 * - POST /xrpc/app.bsky.video.startUpload
 * - POST /xrpc/app.bsky.video.uploadPart
 * - POST /xrpc/app.bsky.video.finishUpload
 * - POST /xrpc/app.bsky.video.abortUpload
 * - GET  /xrpc/app.bsky.video.getUploadStatus
 *
 * Plus HLS playlist/segment/thumbnail serving under /video/:did/:cid/*
 */

import { spawn } from 'child_process';
import { createHash, randomUUID } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { and, eq, gte, sql } from 'drizzle-orm';
import { CID } from 'multiformats/cid';
import { sha256 } from 'multiformats/hashes/sha2';
import { db } from '../db';
import { videoJobs, videoUploads, users } from '@shared/schema';
import { requireAuthDid } from './xrpc/utils/auth-helpers';
import { handleError } from './xrpc/utils/error-handler';
import { imageProcessor } from './image-processor';

const MAX_VIDEO_BYTES = parseInt(
  process.env.VIDEO_MAX_UPLOAD_BYTES || String(100 * 1024 * 1024),
  10
);
const DAILY_VIDEO_COUNT_LIMIT = parseInt(
  process.env.VIDEO_DAILY_COUNT_LIMIT || '25',
  10
);
const DAILY_VIDEO_BYTES_LIMIT = parseInt(
  process.env.VIDEO_DAILY_BYTES_LIMIT || String(500 * 1024 * 1024),
  10
);
const DEFAULT_PART_SIZE = 5 * 1024 * 1024; // 5 MiB

function getVideoBaseDir(): string {
  return path.join(
    process.env.MEDIA_STORAGE_DIR ||
      path.join(os.tmpdir(), 'aurora-prism-media'),
    'videos'
  );
}

function sanitizeSegment(seg: string): string {
  return path.basename(seg).replace(/[^a-zA-Z0-9._:-]/g, '_');
}

function resolveSafeVideoPath(...segments: string[]): string {
  const resolvedBase = path.resolve(getVideoBaseDir());
  const safeSegments = segments.map(sanitizeSegment);
  const resolvedTarget = path.resolve(resolvedBase, ...safeSegments);
  if (
    resolvedTarget !== resolvedBase &&
    !resolvedTarget.startsWith(resolvedBase + path.sep)
  ) {
    throw new Error('Invalid video storage path');
  }
  return resolvedTarget;
}

async function readRawStream(req: Request, maxBytes: number): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) {
    if (req.body.length > maxBytes) {
      throw new Error('PayloadTooLarge');
    }
    return req.body;
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error('PayloadTooLarge');
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function runCommand(
  cmd: string,
  args: string[],
  timeoutMs: number = 60_000
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
    }, timeoutMs);

    proc.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout, stderr: err.message });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function ensureUserRow(did: string): Promise<void> {
  await db
    .insert(users)
    .values({ did, handle: 'handle.invalid' })
    .onConflictDoNothing();
}

function formatJobStatusView(job: {
  jobId: string;
  userDid: string;
  state: string;
  progress: number;
  blobRef?: unknown;
  error?: string | null;
}) {
  const view: Record<string, unknown> = {
    $type: 'app.bsky.video.defs#jobStatus',
    jobId: job.jobId,
    did: job.userDid,
    state: job.state,
    progress: job.progress,
  };
  if (job.blobRef && typeof job.blobRef === 'object') {
    view.blob = job.blobRef;
  }
  if (job.error) {
    view.error = job.error;
    view.failureCode = 'encoding_failure';
    view.message = job.error;
  }
  return view;
}

async function transcodeVideoJob(
  jobId: string,
  userDid: string,
  inputPath: string
): Promise<void> {
  const jobWorkDir = resolveSafeVideoPath('jobs', jobId);
  await fs.promises.mkdir(jobWorkDir, { recursive: true });
  const mp4OutPath = resolveSafeVideoPath('jobs', jobId, 'output.mp4');
  const thumbOutPath = resolveSafeVideoPath('jobs', jobId, 'thumbnail.jpg');

  try {
    await db
      .update(videoJobs)
      .set({ state: 'JOB_STATE_ENCODING', progress: 25, updatedAt: new Date() })
      .where(eq(videoJobs.jobId, jobId));
    await db
      .update(videoUploads)
      .set({ state: 'processing', updatedAt: new Date() })
      .where(eq(videoUploads.jobId, jobId));

    // Probe input to validate it is a genuine media container with a video stream
    const probe = await runCommand('ffprobe', [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'json',
      inputPath,
    ]);

    let hasVideoStream = false;
    if (probe.code === 0) {
      try {
        const parsed = JSON.parse(probe.stdout) as {
          streams?: Array<{ codec_name?: string }>;
        };
        hasVideoStream = Boolean(parsed.streams && parsed.streams.length > 0);
      } catch {
        hasVideoStream = false;
      }
    }

    if (!hasVideoStream) {
      throw new Error('Input file does not contain a valid video stream');
    }

    // Transcode to web-compatible H.264 + AAC faststart MP4
    const encodeMp4 = await runCommand('ffmpeg', [
      '-y',
      '-i',
      inputPath,
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-pix_fmt',
      'yuv420p',
      '-vf',
      'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-movflags',
      '+faststart',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      mp4OutPath,
    ]);

    if (encodeMp4.code !== 0) {
      throw new Error(
        `FFmpeg MP4 transcode failed: ${encodeMp4.stderr.slice(-300)}`
      );
    }

    await db
      .update(videoJobs)
      .set({ state: 'JOB_STATE_ENCODED', progress: 70, updatedAt: new Date() })
      .where(eq(videoJobs.jobId, jobId));

    // Compute canonical raw CIDv1 (codec 0x55) of transcoded MP4
    const mp4Bytes = await fs.promises.readFile(mp4OutPath);
    const digest = await sha256.digest(mp4Bytes);
    const outputCid = CID.createV1(0x55, digest).toString();

    // Publish output directory under /video/:did/:cid/ for HLS & thumbnail serving
    const outMediaDir = resolveSafeVideoPath('published', userDid, outputCid);
    await fs.promises.mkdir(outMediaDir, { recursive: true });
    const finalMp4Path = resolveSafeVideoPath(
      'published',
      userDid,
      outputCid,
      'video.mp4'
    );
    await fs.promises.copyFile(mp4OutPath, finalMp4Path);

    // Generate HLS playlist & segments
    await runCommand('ffmpeg', [
      '-y',
      '-i',
      finalMp4Path,
      '-codec:',
      'copy',
      '-start_number',
      '0',
      '-hls_time',
      '4',
      '-hls_list_size',
      '0',
      '-f',
      'hls',
      path.join(outMediaDir, 'playlist.m3u8'),
    ]);

    // Extract first-frame JPEG thumbnail
    const thumbRes = await runCommand('ffmpeg', [
      '-y',
      '-i',
      finalMp4Path,
      '-frames:v',
      '1',
      '-q:v',
      '3',
      thumbOutPath,
    ]);
    let finalThumbPath: string | null = null;
    if (thumbRes.code === 0 && fs.existsSync(thumbOutPath)) {
      finalThumbPath = path.join(outMediaDir, 'thumbnail.jpg');
      await fs.promises.copyFile(thumbOutPath, finalThumbPath);
    }

    // Also store raw MP4 in local blob store so com.atproto.sync.getBlob can serve it directly
    await imageProcessor.putLocalBlob(
      userDid,
      outputCid,
      mp4Bytes,
      'video/mp4'
    );

    const blobRef = {
      $type: 'blob',
      ref: { $link: outputCid },
      mimeType: 'video/mp4',
      size: mp4Bytes.length,
    };

    await db
      .update(videoJobs)
      .set({
        state: 'JOB_STATE_COMPLETED',
        progress: 100,
        blobRef,
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(videoJobs.jobId, jobId));

    await db
      .update(videoUploads)
      .set({
        state: 'completed',
        completedJobId: jobId,
        outputCid,
        outputPath: finalMp4Path,
        thumbPath: finalThumbPath,
        updatedAt: new Date(),
      })
      .where(eq(videoUploads.jobId, jobId));
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Video processing failed';
    await db
      .update(videoJobs)
      .set({
        state: 'JOB_STATE_FAILED',
        error: msg,
        updatedAt: new Date(),
      })
      .where(eq(videoJobs.jobId, jobId));
    await db
      .update(videoUploads)
      .set({
        state: 'failed',
        failureReason: msg,
        updatedAt: new Date(),
      })
      .where(eq(videoUploads.jobId, jobId));
  } finally {
    await fs.promises
      .rm(jobWorkDir, { recursive: true, force: true })
      .catch(() => {});
    await fs.promises.rm(inputPath, { force: true }).catch(() => {});
  }
}

export async function getUploadLimits(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const [usage] = await db
      .select({
        count: sql<number>`count(*)::int`,
        bytes: sql<number>`coalesce(sum(${videoUploads.sizeBytes}), 0)::bigint`,
      })
      .from(videoUploads)
      .where(
        and(
          eq(videoUploads.userDid, userDid),
          gte(videoUploads.createdAt, since)
        )
      );

    const usedVideos = Number(usage?.count || 0);
    const usedBytes = Number(usage?.bytes || 0);
    const remainingDailyVideos = Math.max(
      0,
      DAILY_VIDEO_COUNT_LIMIT - usedVideos
    );
    const remainingDailyBytes = Math.max(
      0,
      DAILY_VIDEO_BYTES_LIMIT - usedBytes
    );

    res.json({
      canUpload: remainingDailyVideos > 0 && remainingDailyBytes > 0,
      remainingDailyVideos,
      remainingDailyBytes,
    });
  } catch (error) {
    handleError(res, error, 'getUploadLimits');
  }
}

export async function getJobStatus(req: Request, res: Response): Promise<void> {
  try {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(req.query);
    const [job] = await db
      .select()
      .from(videoJobs)
      .where(eq(videoJobs.jobId, jobId))
      .limit(1);

    if (!job) {
      res.status(404).json({
        error: 'JobNotFound',
        message: `Video job not found: ${jobId}`,
      });
      return;
    }

    res.json({
      jobStatus: formatJobStatusView(job),
    });
  } catch (error) {
    handleError(res, error, 'getJobStatus');
  }
}

export async function uploadVideo(req: Request, res: Response): Promise<void> {
  try {
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    await ensureUserRow(userDid);

    let videoBytes: Buffer;
    try {
      videoBytes = await readRawStream(req, MAX_VIDEO_BYTES);
    } catch (e) {
      if (e instanceof Error && e.message === 'PayloadTooLarge') {
        res.status(413).json({
          error: 'PayloadTooLarge',
          message: `Video exceeds ${MAX_VIDEO_BYTES} bytes limit`,
        });
        return;
      }
      throw e;
    }

    if (videoBytes.length === 0) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Empty video body',
      });
      return;
    }

    const jobId = `vid-${randomUUID()}`;
    const mimeType =
      (req.headers['content-type'] || 'video/mp4').split(';')[0].trim() ||
      'video/mp4';
    const stagingDir = path.join(getVideoBaseDir(), 'staging');
    await fs.promises.mkdir(stagingDir, { recursive: true });
    const inputPath = path.join(stagingDir, `${jobId}.bin`);
    await fs.promises.writeFile(inputPath, videoBytes);

    const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
    await db.insert(videoJobs).values({
      jobId,
      userDid,
      state: 'JOB_STATE_CREATED',
      progress: 0,
    });
    await db.insert(videoUploads).values({
      jobId,
      userDid,
      mimeType,
      sizeBytes: videoBytes.length,
      partSizeBytes: videoBytes.length,
      partCount: 1,
      receivedParts: [1],
      state: 'processing',
      expiresAt,
    });

    // Kick off asynchronous FFmpeg transcoding
    void transcodeVideoJob(jobId, userDid, inputPath);

    res.json({
      jobStatus: {
        $type: 'app.bsky.video.defs#jobStatus',
        jobId,
        did: userDid,
        state: 'JOB_STATE_CREATED',
        progress: 0,
      },
    });
  } catch (error) {
    handleError(res, error, 'uploadVideo');
  }
}

export async function startUpload(req: Request, res: Response): Promise<void> {
  try {
    const body = z
      .object({
        sizeBytes: z.number().int().positive().max(MAX_VIDEO_BYTES),
        mimeType: z.string().min(1),
        name: z.string().optional(),
        durationMs: z.number().int().optional(),
        width: z.number().int().optional(),
        height: z.number().int().optional(),
      })
      .parse(req.body);

    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;
    await ensureUserRow(userDid);

    const jobId = `vmp-${randomUUID()}`;
    const partSizeBytes = Math.min(body.sizeBytes, DEFAULT_PART_SIZE);
    const partCount = Math.max(1, Math.ceil(body.sizeBytes / partSizeBytes));
    const expiresAt = new Date(Date.now() + 2 * 60 * 60 * 1000);

    await db.insert(videoJobs).values({
      jobId,
      userDid,
      state: 'JOB_STATE_CREATED',
      progress: 0,
    });
    await db.insert(videoUploads).values({
      jobId,
      userDid,
      mimeType: body.mimeType,
      sizeBytes: body.sizeBytes,
      partSizeBytes,
      partCount,
      receivedParts: [],
      state: 'created',
      expiresAt,
    });

    const partsDir = path.join(getVideoBaseDir(), 'parts', jobId);
    await fs.promises.mkdir(partsDir, { recursive: true });

    res.json({
      jobId,
      partSizeBytes,
      partCount,
      expiresAt: expiresAt.toISOString(),
    });
  } catch (error) {
    handleError(res, error, 'startUpload');
  }
}

export async function uploadPart(req: Request, res: Response): Promise<void> {
  try {
    const query = z
      .object({
        jobId: z.string().min(1),
        partNumber: z.coerce.number().int().min(1),
      })
      .parse(req.query);

    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const [upload] = await db
      .select()
      .from(videoUploads)
      .where(
        and(
          eq(videoUploads.jobId, query.jobId),
          eq(videoUploads.userDid, userDid)
        )
      )
      .limit(1);

    if (!upload) {
      res.status(404).json({
        error: 'UploadNotFound',
        message: `Upload session not found: ${query.jobId}`,
      });
      return;
    }
    if (upload.state !== 'created' && upload.state !== 'uploading') {
      res.status(400).json({
        error: 'InvalidUploadState',
        message: `Cannot upload part in state ${upload.state}`,
      });
      return;
    }
    if (query.partNumber > upload.partCount) {
      res.status(400).json({
        error: 'InvalidPartNumber',
        message: `partNumber ${query.partNumber} exceeds partCount ${upload.partCount}`,
      });
      return;
    }

    const partBytes = await readRawStream(
      req,
      upload.partSizeBytes + 1024 * 1024
    );
    const partsDir = resolveSafeVideoPath('parts', query.jobId);
    await fs.promises.mkdir(partsDir, { recursive: true });
    const partFilePath = resolveSafeVideoPath(
      'parts',
      query.jobId,
      `part-${query.partNumber}`
    );
    await fs.promises.writeFile(partFilePath, partBytes);

    const existingParts = Array.isArray(upload.receivedParts)
      ? upload.receivedParts
      : [];
    const updatedParts = Array.from(
      new Set([...existingParts, query.partNumber])
    ).sort((a, b) => a - b);

    await db
      .update(videoUploads)
      .set({ receivedParts: updatedParts, updatedAt: new Date() })
      .where(eq(videoUploads.jobId, query.jobId));

    res.json({
      partNumber: query.partNumber,
      sizeBytes: partBytes.length,
    });
  } catch (error) {
    handleError(res, error, 'uploadPart');
  }
}

export async function finishUpload(req: Request, res: Response): Promise<void> {
  try {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const [upload] = await db
      .select()
      .from(videoUploads)
      .where(
        and(eq(videoUploads.jobId, jobId), eq(videoUploads.userDid, userDid))
      )
      .limit(1);

    if (!upload) {
      res.status(404).json({
        error: 'UploadNotFound',
        message: `Upload session not found: ${jobId}`,
      });
      return;
    }

    const received = new Set(
      Array.isArray(upload.receivedParts) ? upload.receivedParts : []
    );
    for (let i = 1; i <= upload.partCount; i++) {
      if (!received.has(i)) {
        res.status(400).json({
          error: 'IncompleteUpload',
          message: `Missing part ${i} of ${upload.partCount}`,
        });
        return;
      }
    }

    const partsDir = resolveSafeVideoPath('parts', jobId);
    const stagingDir = resolveSafeVideoPath('staging');
    await fs.promises.mkdir(stagingDir, { recursive: true });
    const assembledPath = resolveSafeVideoPath('staging', `${jobId}.bin`);

    const buffers: Buffer[] = [];
    for (let i = 1; i <= upload.partCount; i++) {
      const partFilePath = resolveSafeVideoPath('parts', jobId, `part-${i}`);
      buffers.push(await fs.promises.readFile(partFilePath));
    }
    await fs.promises.writeFile(assembledPath, Buffer.concat(buffers));
    await fs.promises
      .rm(partsDir, { recursive: true, force: true })
      .catch(() => {});

    await db
      .update(videoUploads)
      .set({
        state: 'finishing',
        completedJobId: jobId,
        updatedAt: new Date(),
      })
      .where(eq(videoUploads.jobId, jobId));

    void transcodeVideoJob(jobId, userDid, assembledPath);

    const [job] = await db
      .select()
      .from(videoJobs)
      .where(eq(videoJobs.jobId, jobId))
      .limit(1);

    res.json({
      completedJobId: jobId,
      jobStatus: job
        ? formatJobStatusView(job)
        : {
            $type: 'app.bsky.video.defs#jobStatus',
            jobId,
            did: userDid,
            state: 'JOB_STATE_CREATED',
            progress: 0,
          },
    });
  } catch (error) {
    handleError(res, error, 'finishUpload');
  }
}

export async function abortUpload(req: Request, res: Response): Promise<void> {
  try {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(req.body);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const [upload] = await db
      .select()
      .from(videoUploads)
      .where(
        and(eq(videoUploads.jobId, jobId), eq(videoUploads.userDid, userDid))
      )
      .limit(1);

    if (!upload) {
      res.status(404).json({
        error: 'UploadNotFound',
        message: `Upload session not found: ${jobId}`,
      });
      return;
    }

    const partsDir = resolveSafeVideoPath('parts', jobId);
    await fs.promises
      .rm(partsDir, { recursive: true, force: true })
      .catch(() => {});

    await db
      .update(videoUploads)
      .set({
        state: 'aborted',
        failureReason: 'Aborted by client',
        updatedAt: new Date(),
      })
      .where(eq(videoUploads.jobId, jobId));

    await db
      .update(videoJobs)
      .set({
        state: 'JOB_STATE_FAILED',
        error: 'Aborted by client',
        updatedAt: new Date(),
      })
      .where(eq(videoJobs.jobId, jobId));

    res.json({
      state: 'aborted',
      failureReason: 'Aborted by client',
    });
  } catch (error) {
    handleError(res, error, 'abortUpload');
  }
}

export async function getUploadStatus(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { jobId } = z.object({ jobId: z.string().min(1) }).parse(req.query);
    const userDid = await requireAuthDid(req, res);
    if (!userDid) return;

    const [upload] = await db
      .select()
      .from(videoUploads)
      .where(
        and(eq(videoUploads.jobId, jobId), eq(videoUploads.userDid, userDid))
      )
      .limit(1);

    if (!upload) {
      res.status(404).json({
        error: 'UploadNotFound',
        message: `Upload session not found: ${jobId}`,
      });
      return;
    }

    const [job] = await db
      .select()
      .from(videoJobs)
      .where(eq(videoJobs.jobId, jobId))
      .limit(1);

    res.json({
      jobId: upload.jobId,
      partSizeBytes: upload.partSizeBytes,
      partCount: upload.partCount,
      receivedParts: Array.isArray(upload.receivedParts)
        ? upload.receivedParts
        : [],
      expiresAt: upload.expiresAt.toISOString(),
      state: upload.state,
      ...(upload.completedJobId
        ? { completedJobId: upload.completedJobId }
        : {}),
      ...(job ? { jobStatus: formatJobStatusView(job) } : {}),
      ...(upload.failureReason ? { failureReason: upload.failureReason } : {}),
    });
  } catch (error) {
    handleError(res, error, 'getUploadStatus');
  }
}

/**
 * Serve transcoded HLS playlists, segments, MP4s, and thumbnails
 * GET /video/:did/:cid/:asset
 */
export async function serveTranscodedVideoAsset(
  req: Request,
  res: Response
): Promise<void> {
  try {
    const { did, cid, asset } = req.params;
    const requestedAsset = asset || 'playlist.m3u8';
    if (
      requestedAsset.includes('..') ||
      requestedAsset.includes('/') ||
      requestedAsset.includes('\\') ||
      !/^[a-zA-Z0-9._-]+$/.test(requestedAsset)
    ) {
      res.status(400).json({
        error: 'InvalidRequest',
        message: 'Invalid video asset name',
      });
      return;
    }

    const safeAsset = path.basename(requestedAsset);
    const filePath = resolveSafeVideoPath('published', did, cid, safeAsset);

    if (!fs.existsSync(filePath)) {
      res
        .status(404)
        .json({ error: 'NotFound', message: 'Video asset not found' });
      return;
    }

    const contentType = safeAsset.endsWith('.m3u8')
      ? 'application/vnd.apple.mpegurl'
      : safeAsset.endsWith('.ts')
        ? 'video/mp2t'
        : safeAsset.endsWith('.jpg')
          ? 'image/jpeg'
          : 'video/mp4';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    fs.createReadStream(filePath).pipe(res);
  } catch (error) {
    // Avoid unused import warning for createHash while keeping deterministic helpers clean
    void createHash;
    handleError(res, error, 'serveTranscodedVideoAsset');
  }
}
