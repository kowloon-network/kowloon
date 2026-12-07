// Audio length is read from the stream, so it must survive tag stripping.
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { parseDuration, probeDuration } from "#methods/files/probeDuration.js";
import { stripMediaMetadata } from "#methods/files/stripMediaMetadata.js";

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0;
const itFfmpeg = hasFfmpeg ? it : it.skip;

describe("parseDuration", () => {
  it("reads format.duration, rounded to a tenth", () => {
    expect(parseDuration('{"format":{"duration":"183.456"}}')).toBe(183.5);
  });
  it("is null for missing, zero or junk", () => {
    expect(parseDuration("{}")).toBeNull();
    expect(parseDuration('{"format":{"duration":"0"}}')).toBeNull();
    expect(parseDuration('{"format":{"duration":"N/A"}}')).toBeNull();
    expect(parseDuration("not json")).toBeNull();
  });
});

describe("probeDuration", () => {
  let dir;
  beforeAll(() => { dir = mkdtempSync(join(tmpdir(), "kowloon-dur-test-")); });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("is null for a file that isn't media", async () => {
    expect(await probeDuration(join(dir, "nope.mp3"))).toBeNull();
  });

  itFfmpeg("measures an mp3, and still does after its ID3 tags are stripped", async () => {
    const mp3 = join(dir, "tone.mp3");
    const r = spawnSync("ffmpeg", [
      "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
      "-metadata", "title=Secret Title", "-metadata", "artist=Someone",
      "-id3v2_version", "3", mp3,
    ]);
    expect(r.status).toBe(0);
    const before = await probeDuration(mp3);
    expect(before).toBeGreaterThan(2.8);
    expect(before).toBeLessThan(3.2);

    const cleaned = await stripMediaMetadata(mp3, "audio/mpeg");
    const after = await probeDuration(cleaned || mp3);
    expect(after).toBeGreaterThan(2.8);
    expect(after).toBeLessThan(3.2);
  });
});
