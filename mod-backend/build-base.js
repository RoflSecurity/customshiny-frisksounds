"use strict";

const { access, chmod, lstat, mkdir, readdir, rename, rm } = require("node:fs/promises");
const { constants } = require("node:fs");
const { dirname, join, resolve } = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);
const BASE_DIR = __dirname;
const SOURCE_DIR = resolve(BASE_DIR, "assets/vierge/Shiny+FriskSoundsOnly");
const OUTPUT_DIR = resolve(BASE_DIR, "assets/custom");
const OUTPUT_ARCHIVE = join(OUTPUT_DIR, "base.mod");

const REQUIRED_AUDIO_ENTRIES = [
    "sounds/2/1394.ogg",
    "sounds/2/1394.mp3"
];

async function verifyWavSidecars(directory, totals = { wav: 0, ogg: 0, mp3: 0 }) {
    const entries = await readdir(directory, { withFileTypes: true });

    for (const entry of entries) {
        const fullPath = join(directory, entry.name);

        if (entry.isSymbolicLink()) {
            throw new Error(`Symbolic links are not allowed in the base mod tree: ${fullPath}`);
        }

        if (entry.isDirectory()) {
            await verifyWavSidecars(fullPath, totals);
            continue;
        }

        if (!entry.isFile()) continue;

        const lowerName = entry.name.toLowerCase();
        if (lowerName.endsWith(".ogg")) totals.ogg++;
        if (lowerName.endsWith(".mp3")) totals.mp3++;

        if (!lowerName.endsWith(".wav")) continue;

        totals.wav++;
        const basePath = fullPath.slice(0, -4);

        for (const extension of [".ogg", ".mp3"]) {
            const sidecarPath = `${basePath}${extension}`;
            const sidecarInfo = await lstat(sidecarPath).catch(() => null);

            if (
                !sidecarInfo ||
                !sidecarInfo.isFile() ||
                sidecarInfo.isSymbolicLink() ||
                sidecarInfo.size === 0
            ) {
                throw new Error(`Missing or invalid audio sidecar for ${fullPath}: expected ${sidecarPath}`);
            }
        }
    }

    return totals;
}

async function main() {
    const sourceInfo = await lstat(SOURCE_DIR);
    if (!sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
        throw new Error(`Source directory is missing or invalid: ${SOURCE_DIR}`);
    }

    await access(SOURCE_DIR, constants.R_OK);

    const audioTotals = await verifyWavSidecars(SOURCE_DIR);
    console.log(
        `Source audio files: ${audioTotals.wav} WAV, ${audioTotals.ogg} OGG, ${audioTotals.mp3} MP3`
    );

    for (const entry of REQUIRED_AUDIO_ENTRIES) {
        const info = await lstat(join(SOURCE_DIR, entry));
        if (!info.isFile() || info.isSymbolicLink() || info.size === 0) {
            throw new Error(`Required audio file is missing, empty or unsafe: ${entry}`);
        }
    }

    await mkdir(OUTPUT_DIR, { recursive: true, mode: 0o700 });

    const temporaryArchive = join(
        OUTPUT_DIR,
        `.base-${process.pid}-${randomUUID()}.mod.tmp`
    );

    try {
        console.log("Building base.mod from vierge/ using ZIP STORE...");

        await execFileAsync(
            "zip",
            ["-q", "-r", "-0", temporaryArchive, "."],
            {
                cwd: SOURCE_DIR,
                timeout: 10 * 60 * 1000,
                maxBuffer: 4 * 1024 * 1024
            }
        );

        const archiveInfo = await lstat(temporaryArchive);
        if (!archiveInfo.isFile() || archiveInfo.isSymbolicLink() || archiveInfo.size === 0) {
            throw new Error("ZIP did not create a valid non-empty base archive");
        }

        console.log("Checking ZIP integrity...");
        await execFileAsync(
            "unzip",
            ["-tqq", temporaryArchive],
            {
                timeout: 10 * 60 * 1000,
                maxBuffer: 4 * 1024 * 1024
            }
        );

        const { stdout } = await execFileAsync(
            "unzip",
            ["-Z1", temporaryArchive],
            {
                timeout: 60000,
                maxBuffer: 16 * 1024 * 1024
            }
        );

        const listedEntries = stdout.split(/\r?\n/).filter(Boolean);
        const entries = new Set(listedEntries);

        if (entries.size !== listedEntries.length) {
            throw new Error("Base archive contains duplicate ZIP entry names");
        }

        const missing = REQUIRED_AUDIO_ENTRIES.filter(entry => !entries.has(entry));

        if (missing.length) {
            throw new Error(
                `Base archive is missing required OGG/MP3 entries:\n${missing.join("\n")}`
            );
        }

        await chmod(temporaryArchive, 0o600);
        await rename(temporaryArchive, OUTPUT_ARCHIVE);

        const finalInfo = await lstat(OUTPUT_ARCHIVE);
        console.log("Base archive created successfully.");
        console.log(`Path: ${OUTPUT_ARCHIVE}`);
        console.log(`Size: ${finalInfo.size} bytes`);
        console.log(`Entries: ${entries.size}`);
        console.log("Compression: STORE (no compression)");
    } finally {
        await rm(temporaryArchive, { force: true }).catch(() => {});
    }
}

main().catch(error => {
    console.error("BASE ARCHIVE BUILD FAILED:", error.message);
    process.exitCode = 1;
});
