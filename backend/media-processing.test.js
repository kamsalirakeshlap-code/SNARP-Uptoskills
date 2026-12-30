import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createMediaProcessor, ffmpegArguments, MEDIA_RENDITIONS, thumbnailTimestamp } from './media-processing.js'

test('media renditions use bounded H.264/AAC MP4 encoding at 360p, 480p and 720p', () => {
  assert.deepEqual(MEDIA_RENDITIONS.map(({ resolution }) => resolution), [360, 480, 720])
  for (const spec of MEDIA_RENDITIONS) {
    const args = ffmpegArguments(spec, 'source.mov', `${spec.resolution}.mp4`)
    assert.equal(args[args.indexOf('-i') + 1], 'source.mov')
    assert.equal(args[args.indexOf('-vf') + 1], `scale=-2:min(${spec.resolution},ih):flags=lanczos`)
    assert.equal(args[args.indexOf('-c:v') + 1], 'libx264')
    assert.equal(args[args.indexOf('-c:a') + 1], 'aac')
    assert.equal(args[args.indexOf('-maxrate') + 1], spec.bitrate)
    assert.ok(args.includes('+faststart'))
  }
})

test('thumbnail timestamp is selected within the video duration', () => {
  assert.equal(thumbnailTimestamp(20), 3)
  assert.equal(thumbnailTimestamp(0.2), 0.1)
  assert.equal(thumbnailTimestamp(null), 0)
})

test('failed background transcodes retry with backoff and eventually become terminal', async () => {
  for (const [attempts, expectedStatus] of [[1, 'queued'], [4, 'failed']]) {
    const updates = []
    const pool = {
      async query(sql, values) {
        if (sql.includes('WITH candidate')) {
          return { rows: [{ id: 'media-id', processing_attempts: attempts, duration: 10, data: Buffer.from('not a video') }] }
        }
        if (sql.includes('SET processing_status = $2')) updates.push(values)
        return { rows: [], rowCount: 1 }
      }
    }
    const errors = []
    const worker = createMediaProcessor({
      pool,
      imagekit: null,
      ffmpegPath: 'missing-ffmpeg-test-binary',
      log: (...event) => errors.push(event),
    })

    await worker.drain()

    assert.equal(updates.length, 1)
    assert.equal(updates[0][1], expectedStatus)
    assert.equal(updates[0][2].includes('ENOENT'), true)
    assert.equal(updates[0][3] instanceof Date, attempts < 4)
    assert.equal(errors[0][1], 'media_processing_failed')
    assert.equal(errors[0][2].terminal, attempts >= 4)
  }
})
