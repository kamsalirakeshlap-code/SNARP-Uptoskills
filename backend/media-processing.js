import { spawn } from 'node:child_process'
import { openAsBlob } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { deleteFile, reelUserFolder } from './reel.js'

const SPECS = [
  { resolution: 360, bitrate: '500k', buffer: '1000k' },
  { resolution: 480, bitrate: '900k', buffer: '1800k' },
  { resolution: 720, bitrate: '1800k', buffer: '3600k' },
]
const MAX_ATTEMPTS = 4
const RETRY_DELAY_MS = 30_000
const MAX_REEL_BYTES = 100 * 1024 * 1024
const IMAGEKIT_UPLOAD_URL = 'https://upload.imagekit.io/api/v2/files/upload'

export function ffmpegArguments(spec, inputPath, outputPath) {
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-i', inputPath,
    '-map', '0:v:0', '-map', '0:a?',
    '-vf', `scale=-2:min(${spec.resolution},ih):flags=lanczos`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '23',
    '-maxrate', spec.bitrate, '-bufsize', spec.buffer,
    '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k',
    '-movflags', '+faststart', outputPath,
  ]
}

export function thumbnailTimestamp(duration) {
  const seconds = Number(duration)
  if (!Number.isFinite(seconds) || seconds <= 0) return 0
  return Math.max(0, Math.min(Math.max(seconds * 0.15, 0.1), seconds - 0.1))
}

function runFfmpeg(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
    let stderr = ''
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      child.kill()
    }, 20 * 60 * 1000)
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-8000) })
    child.once('error', (err) => { clearTimeout(timer); reject(err) })
    child.once('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve()
      else if (timedOut) reject(new Error('FFmpeg exceeded the 20-minute processing limit'))
      else reject(new Error(`FFmpeg exited with code ${code}: ${stderr.trim() || 'no diagnostic output'}`))
    })
  })
}

async function downloadVideo(url, outputPath, maxBytes = MAX_REEL_BYTES) {
  const parsed = new URL(url)
  if (parsed.protocol !== 'https:') throw new Error('Video source must use HTTPS')
  const response = await fetch(parsed, { signal: AbortSignal.timeout(120_000) })
  if (!response.ok) throw new Error(`Video download failed with ${response.status}`)
  const declaredSize = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredSize) && declaredSize > maxBytes) throw new Error('Video source exceeds the configured size limit')
  const buffer = Buffer.from(await response.arrayBuffer())
  if (!buffer.length || buffer.length > maxBytes) throw new Error('Video source is empty or exceeds the configured size limit')
  await writeFile(outputPath, buffer, { flag: 'wx' })
}

async function encodeFiles(ffmpegPath, inputPath, dir, duration) {
  const variants = new Map()
  for (const spec of SPECS) {
    const outputPath = path.join(dir, `${spec.resolution}.mp4`)
    await runFfmpeg(ffmpegPath, ffmpegArguments(spec, inputPath, outputPath))
    variants.set(spec.resolution, outputPath)
  }
  const thumbnailPath = path.join(dir, 'thumbnail.jpg')
  const timestamp = thumbnailTimestamp(duration)
  await runFfmpeg(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-ss', String(timestamp), '-i', inputPath,
    '-frames:v', '1', '-vf', "scale=w='min(640,iw)':h='min(640,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-q:v', '3', thumbnailPath,
  ])
  return { variants, thumbnailPath }
}

async function uploadImageKit(config, filePath, fileName, folder) {
  const file = await openAsBlob(filePath, { type: fileName.endsWith('.jpg') ? 'image/jpeg' : 'video/mp4' })
  const form = new FormData()
  form.append('file', file, fileName)
  form.append('fileName', fileName)
  form.append('folder', folder)
  form.append('useUniqueFileName', 'true')
  form.append('overwriteFile', 'false')
  const response = await fetch(IMAGEKIT_UPLOAD_URL, {
    method: 'POST',
    headers: { Authorization: `Basic ${Buffer.from(`${config.privateKey}:`).toString('base64')}` },
    body: form,
    signal: AbortSignal.timeout(180_000),
  })
  const body = await response.json().catch(() => null)
  if (!response.ok || !body?.fileId || !body?.url) {
    throw new Error(`ImageKit upload failed with ${response.status}: ${body?.message || 'invalid upload response'}`)
  }
  return body
}

function retryAt(attempts) {
  return new Date(Date.now() + RETRY_DELAY_MS * (2 ** Math.max(0, attempts - 1)))
}

async function markFailed(pool, table, id, attempts, err, log) {
  const terminal = attempts >= MAX_ATTEMPTS
  await pool.query(
    `UPDATE ${table}
     SET processing_status = $2, processing_error = $3, processing_retry_at = $4, processing_started_at = NULL
     WHERE id = $1 AND processing_status = 'processing'`,
    [id, terminal ? 'failed' : 'queued', String(err.message).slice(0, 1000), terminal ? null : retryAt(attempts)],
  )
  log('error', 'media_processing_failed', { mediaType: table === 'reels' ? 'reel' : 'story', mediaId: String(id), attempts, terminal, message: err.message })
}

async function claim(pool, table) {
  await pool.query(
    `UPDATE ${table}
     SET processing_status = 'failed',
         processing_error = COALESCE(processing_error, 'Processing exceeded the worker lease limit'),
         processing_started_at = NULL
     WHERE processing_status = 'processing'
       AND processing_started_at < now() - interval '120 minutes'
       AND processing_attempts >= $1`,
    [MAX_ATTEMPTS],
  )
  const { rows } = await pool.query(
    `WITH candidate AS (
       SELECT id FROM ${table}
       WHERE (processing_status = 'queued' AND (processing_retry_at IS NULL OR processing_retry_at <= now()))
          OR (processing_status = 'processing' AND processing_started_at < now() - interval '120 minutes' AND processing_attempts < $1)
       ORDER BY processing_retry_at NULLS FIRST, id
       FOR UPDATE SKIP LOCKED LIMIT 1
     )
     UPDATE ${table} AS media
     SET processing_status = 'processing', processing_attempts = processing_attempts + 1,
         processing_started_at = now(), processing_error = NULL
     FROM candidate WHERE media.id = candidate.id
     RETURNING media.*`,
    [MAX_ATTEMPTS],
  )
  return rows[0] ?? null
}

async function transcodeReel(pool, imagekit, ffmpegPath, reel, log) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'snarp-reel-'))
  const uploadedIds = []
  try {
    const inputPath = path.join(dir, 'source')
    await downloadVideo(reel.video_url, inputPath)
    const { variants, thumbnailPath } = await encodeFiles(ffmpegPath, inputPath, dir, reel.duration)
    const urls = {}
    for (const [resolution, outputPath] of variants) {
      const uploaded = await uploadImageKit(imagekit, outputPath, `reel-${reel.id}-${resolution}p.mp4`, `${reelUserFolder(reel.user_id)}/processed`)
      uploadedIds.push(uploaded.fileId)
      urls[resolution] = uploaded.url
    }
    const thumbnail = await uploadImageKit(imagekit, thumbnailPath, `reel-${reel.id}-thumbnail.jpg`, `${reelUserFolder(reel.user_id)}/processed`)
    uploadedIds.push(thumbnail.fileId)
    const updated = await pool.query(
      `UPDATE reels
       SET processed_video_urls = $2::jsonb, processed_file_ids = $3::text[],
           thumbnail_url = $4, processing_status = 'ready', processing_error = NULL,
           processing_retry_at = NULL, processing_started_at = NULL
       WHERE id = $1`,
      [reel.id, JSON.stringify(urls), uploadedIds, thumbnail.url],
    )
    if (!updated.rowCount) throw new Error('Reel was removed while processing')
  } catch (err) {
    for (const fileId of uploadedIds) {
      if (!await deleteFile(imagekit, fileId).catch(() => false)) {
        await pool.query('INSERT INTO reel_file_trash (file_id) VALUES ($1) ON CONFLICT DO NOTHING', [fileId])
      }
    }
    await markFailed(pool, 'reels', reel.id, reel.processing_attempts, err, log)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function transcodeStory(pool, ffmpegPath, story, log) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'snarp-story-'))
  try {
    const inputPath = path.join(dir, 'source')
    await writeFile(inputPath, story.data, { flag: 'wx' })
    const { variants, thumbnailPath } = await encodeFiles(ffmpegPath, inputPath, dir, story.duration)
    const encoded = {}
    for (const [resolution, outputPath] of variants) encoded[resolution] = await readFile(outputPath)
    const thumbnail = await readFile(thumbnailPath)
    await pool.query(
      `UPDATE story_media
       SET data = $2, data_360 = $3, data_480 = $4, mime = 'video/mp4', thumbnail_data = $5,
           processing_status = 'ready', processing_error = NULL,
           processing_retry_at = NULL, processing_started_at = NULL
       WHERE id = $1`,
      [story.id, encoded[720], encoded[360], encoded[480], thumbnail],
    )
  } catch (err) {
    await markFailed(pool, 'story_media', story.id, story.processing_attempts, err, log)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

export function createMediaProcessor({ pool, imagekit, ffmpegPath = process.env.FFMPEG_PATH?.trim() || 'ffmpeg', log = console.log }) {
  let running = false
  const drain = async () => {
    if (running) return
    running = true
    try {
      if (imagekit) {
        const reel = await claim(pool, 'reels')
        if (reel) await transcodeReel(pool, imagekit, ffmpegPath, reel, log)
      }
      const story = await claim(pool, 'story_media')
      if (story) await transcodeStory(pool, ffmpegPath, story, log)
    } finally {
      running = false
    }
  }
  return { drain }
}

export const MEDIA_RENDITIONS = SPECS.map(({ resolution, bitrate, buffer }) => ({ resolution, bitrate, buffer }))
