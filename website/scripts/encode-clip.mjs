#!/usr/bin/env node
// Turns a screen recording into a landing-page clip: H.264 MP4 without sound, ready to stream
// (faststart), plus a poster with its first frame. Needs ffmpeg on the PATH.
//
//   node scripts/encode-clip.mjs <recording> <name> [--lang es|en] [--start 2.5] [--end 31]
//                                [--speed 1.25] [--width 1600] [--crf 28]
//
// <name> is the screenshot it replaces (analysis, database, training, preparation, books).
// Output: src/assets/clips/<lang>/<name>.mp4 and .jpg (src/assets/clips/ without --lang).

import { execFileSync } from "node:child_process";
import { mkdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const NAMES = ["analysis", "database", "training", "preparation", "books"];
const LIMIT_MIB = 4;

const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
        lang: { type: "string" },
        start: { type: "string" },
        end: { type: "string" },
        speed: { type: "string", default: "1" },
        width: { type: "string", default: "1600" },
        crf: { type: "string", default: "28" },
    },
});

const [input, name] = positionals;
if (!input || !name) {
    console.error("Usage: node scripts/encode-clip.mjs <recording> <name> [--lang es|en] [--start s] [--end s] [--speed x] [--width px] [--crf n]");
    process.exit(1);
}
if (!NAMES.includes(name)) {
    console.error(`Unknown name "${name}". Use one of: ${NAMES.join(", ")}.`);
    process.exit(1);
}
if (values.lang && !["es", "en"].includes(values.lang)) {
    console.error('--lang must be "es" or "en".');
    process.exit(1);
}
const speed = Number(values.speed);
if (!(speed > 0)) {
    console.error("--speed must be a positive number.");
    process.exit(1);
}

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const folder = join(root, "src", "assets", "clips", ...(values.lang ? [values.lang] : []));
const video = join(folder, `${name}.mp4`);
const poster = join(folder, `${name}.jpg`);
mkdirSync(folder, { recursive: true });

const ffmpeg = (args) => execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { stdio: "inherit" });

try {
    ffmpeg([
        ...(values.start ? ["-ss", values.start] : []),
        ...(values.end ? ["-to", values.end] : []),
        "-i", input,
        "-an",
        "-vf", `setpts=PTS/${speed},fps=30,scale=${values.width}:-2:flags=lanczos`,
        "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p",
        "-preset", "slow", "-crf", values.crf,
        "-movflags", "+faststart",
        video,
    ]);
    ffmpeg(["-i", video, "-frames:v", "1", "-q:v", "3", poster]);
} catch (error) {
    if (error.code === "ENOENT") console.error("ffmpeg was not found. Install it (winget install Gyan.FFmpeg) and open a new terminal.");
    process.exit(1);
}

const mib = statSync(video).size / 1024 / 1024;
console.log(`${video}\n${poster}\n${mib.toFixed(2)} MiB`);
if (mib > LIMIT_MIB) {
    console.warn(`Over ${LIMIT_MIB} MiB: shorten the clip, raise --crf (30–32) or lower --width (1280).`);
}
