// methods/files/probeDuration.js
// How long an audio or video file plays, in seconds, read with ffprobe.
//
// The length comes from the stream itself, not from tags, so it survives
// stripMediaMetadata (which removes ID3 and other tags). Measured once at
// upload and stored on File.duration; apps show it without loading the file.
// Returns null when ffprobe is missing or can't tell -- never throws.

import { spawn } from 'child_process'

export function parseDuration(stdout) {
  try {
    const d = Number(JSON.parse(stdout)?.format?.duration)
    return Number.isFinite(d) && d > 0 ? Math.round(d * 10) / 10 : null
  } catch {
    return null
  }
}

export async function probeDuration(inPath) {
  return new Promise((resolve) => {
    let proc
    try {
      proc = spawn(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'format=duration', '-of', 'json', inPath],
        { stdio: ['ignore', 'pipe', 'ignore'] }
      )
    } catch {
      return resolve(null)
    }
    const out = []
    const timer = setTimeout(() => proc.kill('SIGKILL'), 30000)
    proc.stdout.on('data', (d) => out.push(d))
    proc.on('error', () => { clearTimeout(timer); resolve(null) })
    proc.on('close', (code) => {
      clearTimeout(timer)
      resolve(code === 0 ? parseDuration(Buffer.concat(out).toString()) : null)
    })
  })
}

export default probeDuration
