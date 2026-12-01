// methods/backup/archiveStream.js
// Streaming archive helpers for restore (kept free of app imports so they
// can be unit-tested on their own).

import { spawn } from 'child_process'
import { pipeline, Transform } from 'stream'

// Extract a .tar.gz arriving as a stream (e.g. straight from S3) into `dir`.
// Nothing is held in memory or written to disk but the extracted files.
// onBytes(n) reports compressed bytes read so far.
export function extractArchiveStream(source, dir, { onBytes } = {}) {
  return new Promise((resolve, reject) => {
    const proc = spawn('tar', ['-xzf', '-', '-C', dir], { stdio: ['pipe', 'ignore', 'pipe'] })
    const stderr = []
    proc.stderr.on('data', (d) => stderr.push(d))

    let read = 0
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        read += chunk.length
        if (onBytes) onBytes(read)
        cb(null, chunk)
      },
    })

    let streamErr = null
    let exitCode = null
    let exitSignal = null
    let closed = false
    let piped = false
    const settle = () => {
      if (!closed || !piped) return
      // tar's own failure (corrupt archive) explains more than the broken
      // pipe it leaves behind; but when a read error made us kill tar, the
      // read error is the story, not the signal.
      if (exitCode !== null && exitCode !== 0) {
        reject(new Error(`tar -xzf exited ${exitCode}: ${Buffer.concat(stderr).toString().slice(0, 500)}`))
      } else if (streamErr) {
        reject(streamErr)
      } else if (exitCode !== 0) {
        reject(new Error(`tar -xzf exited ${exitCode ?? exitSignal}: ${Buffer.concat(stderr).toString().slice(0, 500)}`))
      } else {
        resolve(read)
      }
    }
    // EPIPE when tar exits early is reported through tar's exit code instead.
    pipeline(source, counter, proc.stdin, (err) => {
      if (err && err.code !== 'EPIPE') streamErr = err
      piped = true
      if (err) proc.kill()
      settle()
    })
    proc.on('error', (err) => { closed = true; reject(err) })
    proc.on('close', (code, signal) => { exitCode = code; exitSignal = signal; closed = true; settle() })
  })
}

