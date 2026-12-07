"use strict";

const {
    access,
    chmod,
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    rename,
    rm,
    writeFile
} = require("node:fs/promises");
const { constants } = require("node:fs");
const { dirname, join, relative, resolve, sep, isAbsolute } = require("node:path");
const { tmpdir } = require("node:os");
const { spawn } = require("node:child_process");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");

const execFileAsync = promisify(execFile);
const BASE_DIR = __dirname;
const SOURCE_DIR = resolve(BASE_DIR, "assets/vierge/Shiny+FriskSoundsOnly");
const OUTPUT_DIR = resolve(BASE_DIR, "assets/custom");
const BASE_ARCHIVE = join(OUTPUT_DIR, "base.mod");
const EMPTY_ARCHIVE = join(OUTPUT_DIR, "base-empty.mod");
const MUTED_ARCHIVE = join(OUTPUT_DIR, "base-muted.mod");

// Sound IDs that must be silent in Mute others, even when absent from vierge/base.mod.
// Keep all uses base-empty.mod, which contains no audio overrides.
const EXTRA_MUTED_AUDIO_BASES = [
    "sounds/0/38"
];

function isAudioEntry(entry) {
    return /\.(?:ogg|mp3|wav)$/i.test(entry);
}

function createSilentWav() {
    const buffer = Buffer.alloc(44);
    buffer.write("RIFF", 0);
    buffer.writeUInt32LE(36, 4);
    buffer.write("WAVE", 8);
    buffer.write("fmt ", 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(2, 22);
    buffer.writeUInt32LE(44100, 24);
    buffer.writeUInt32LE(176400, 28);
    buffer.writeUInt16LE(4, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write("data", 36);
    buffer.writeUInt32LE(0, 40);
    return buffer;
}

function safeEntryPath(root, entry) {
    const normalized = entry.replace(/^\.\//, "");
    const target = resolve(root, normalized);
    const rel = relative(root, target);

    if (
        !normalized ||
        normalized.startsWith("/") ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
    ) {
        throw new Error(`Unsafe path in base archive: ${entry}`);
    }

    return target;
}

async function runZip(outputPath, cwd, entries) {
    if (!entries.length) {
        throw new Error("Refusing to create an archive without any files");
    }

    await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn("zip", ["-q", "-0", outputPath, "-@"], {
            cwd,
            stdio: ["pipe", "ignore", "pipe"]
        });

        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", chunk => {
            stderr += chunk;
        });

        child.once("error", rejectPromise);
        child.once("close", code => {
            if (code === 0) {
                resolvePromise();
            } else {
                rejectPromise(new Error(`zip failed (${code}): ${stderr.trim()}`));
            }
        });

        child.stdin.on("error", rejectPromise);
        child.stdin.end(`${entries.join("\n")}\n`);
    });
}

async function createArchiveFromEntries(outputPath, cwd, entries) {
    const temporaryPath = `${outputPath}.${process.pid}.tmp`;
    await rm(temporaryPath, { force: true });

    try {
        await runZip(temporaryPath, cwd, entries);
        await execFileAsync("unzip", ["-tq", temporaryPath], {
            timeout: 120000,
            maxBuffer: 2 * 1024 * 1024
        });
        await chmod(temporaryPath, 0o600);
        await rename(temporaryPath, outputPath);
    } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
    }
}

async function addExtraMutedAudio(mutedDir, silentFiles) {
    const soundResourceList = join(mutedDir, "sounds", "res.txt");
    const resourceInfo = await lstat(soundResourceList).catch(() => null);

    if (!resourceInfo || !resourceInfo.isFile() || resourceInfo.isSymbolicLink()) {
        throw new Error("sounds/res.txt is missing or invalid; refusing to build a mute archive without registering the added WAV");
    }

    let resourceText = await readFile(soundResourceList, "utf8");
    const resourceLines = new Set(resourceText.split(/\r?\n/).map(line => line.trim()));
    const addedEntries = [];

    for (const basePath of EXTRA_MUTED_AUDIO_BASES) {
        for (const extension of ["ogg", "mp3", "wav"]) {
            const archiveEntry = `${basePath}.${extension}`;
            const target = safeEntryPath(mutedDir, archiveEntry);
            await mkdir(dirname(target), { recursive: true });

            const silentBuffer = extension === "ogg"
                ? silentFiles.ogg
                : extension === "mp3"
                    ? silentFiles.mp3
                    : silentFiles.wav;

            await writeFile(target, silentBuffer);
            addedEntries.push(archiveEntry);
        }

        const wavResource = `./${basePath.replace(/^sounds\//, "")}.wav`;
        if (!resourceLines.has(wavResource)) {
            resourceText = `${resourceText.replace(/\s*$/, "")}\n${wavResource}\n`;
            resourceLines.add(wavResource);
        }
    }

    await writeFile(soundResourceList, resourceText, "utf8");
    return addedEntries;
}

async function main() {
    const baseInfo = await lstat(BASE_ARCHIVE).catch(() => null);
    if (!baseInfo || !baseInfo.isFile() || baseInfo.isSymbolicLink() || baseInfo.size === 0) {
        throw new Error(`Missing or invalid base archive: ${BASE_ARCHIVE}. Run node build-base.js first.`);
    }

    const sourceInfo = await lstat(SOURCE_DIR).catch(() => null);
    if (!sourceInfo || !sourceInfo.isDirectory() || sourceInfo.isSymbolicLink()) {
        throw new Error(`Source directory is missing or invalid: ${SOURCE_DIR}`);
    }
    await access(SOURCE_DIR, constants.R_OK);

    await mkdir(OUTPUT_DIR, { recursive: true });

    const temporaryRoot = await mkdtemp(join(tmpdir(), "pokechill-base-variants-"));
    const extractedDir = join(temporaryRoot, "extracted");
    const emptyDir = join(temporaryRoot, "empty");
    const mutedDir = join(temporaryRoot, "muted");

    try {
        await mkdir(extractedDir, { recursive: true });
        await execFileAsync("unzip", ["-q", BASE_ARCHIVE, "-d", extractedDir], {
            timeout: 180000,
            maxBuffer: 2 * 1024 * 1024
        });

        const { stdout } = await execFileAsync("unzip", ["-Z1", BASE_ARCHIVE], {
            timeout: 60000,
            maxBuffer: 16 * 1024 * 1024
        });

        const entries = stdout
            .split(/\r?\n/)
            .map(entry => entry.replace(/^\.\//, ""))
            .filter(entry => entry && !entry.endsWith("/"));

        const entrySet = new Set(entries);
        if (entrySet.size !== entries.length) {
            throw new Error("The base archive contains duplicate ZIP entry names");
        }

        const audioEntries = entries.filter(isAudioEntry);
        const nonAudioEntries = entries.filter(entry => !isAudioEntry(entry));

        if (!nonAudioEntries.some(entry => /(^|\/)info\.xml$/i.test(entry))) {
            throw new Error("The base archive does not contain info.xml");
        }

        if (!audioEntries.length) {
            throw new Error("The base archive contains no audio entries");
        }

        if (!entrySet.has("sounds/res.txt")) {
            throw new Error("The base archive does not contain sounds/res.txt");
        }

        const silencePaths = {
            ogg: join(SOURCE_DIR, "sounds", "2", "1394.ogg"),
            mp3: join(SOURCE_DIR, "sounds", "2", "1394.mp3"),
            wav: join(SOURCE_DIR, "sounds", "2", "1394.wav")
        };

        const [silentOgg, silentMp3] = await Promise.all([
            readFile(silencePaths.ogg),
            readFile(silencePaths.mp3)
        ]);
        const silentWav = await readFile(silencePaths.wav).catch(() => createSilentWav());

        if (!silentOgg.length || !silentMp3.length || !silentWav.length) {
            throw new Error("One or more silent source files are empty");
        }

        await cp(extractedDir, emptyDir, { recursive: true });
        for (const entry of audioEntries) {
            await rm(safeEntryPath(emptyDir, entry), { force: true });
        }

        await cp(extractedDir, mutedDir, { recursive: true });
        for (const entry of audioEntries) {
            const target = safeEntryPath(mutedDir, entry);
            const extension = entry.slice(entry.lastIndexOf(".") + 1).toLowerCase();
            const buffer =
                extension === "ogg" ? silentOgg :
                extension === "mp3" ? silentMp3 :
                silentWav;
            await writeFile(target, buffer);
        }

        const addedMuteEntries = await addExtraMutedAudio(mutedDir, {
            ogg: silentOgg,
            mp3: silentMp3,
            wav: silentWav
        });

        const mutedEntries = [...new Set([...nonAudioEntries, ...audioEntries, ...addedMuteEntries])];

        await createArchiveFromEntries(
            EMPTY_ARCHIVE,
            emptyDir,
            nonAudioEntries
        );

        await createArchiveFromEntries(
            MUTED_ARCHIVE,
            mutedDir,
            mutedEntries
        );

        const emptySize = (await lstat(EMPTY_ARCHIVE)).size;
        const mutedSize = (await lstat(MUTED_ARCHIVE)).size;

        const { stdout: mutedList } = await execFileAsync("unzip", ["-Z1", MUTED_ARCHIVE], {
            timeout: 60000,
            maxBuffer: 16 * 1024 * 1024
        });
        const mutedSet = new Set(mutedList.split(/\r?\n/).filter(Boolean));
        const required = [
            "sounds/0/38.wav",
            "sounds/0/38.ogg",
            "sounds/0/38.mp3"
        ];
        const missing = required.filter(entry => !mutedSet.has(entry));
        if (missing.length) {
            throw new Error(`Mute archive is missing required entries: ${missing.join(", ")}`);
        }

        const { stdout: registeredResources } = await execFileAsync(
            "unzip",
            ["-p", MUTED_ARCHIVE, "sounds/res.txt"],
            { timeout: 30000, maxBuffer: 2 * 1024 * 1024 }
        );
        if (!registeredResources.split(/\r?\n/).includes("./0/38.wav")) {
            throw new Error("sounds/0/38.wav exists but is not registered in sounds/res.txt");
        }

        console.log("Base variants created and ZIP integrity checked.");
        console.log(`Original audio entries: ${audioEntries.length}`);
        console.log(`Additional mute-only entries: ${addedMuteEntries.join(", ")}`);
        console.log("Additional WAV resource registration: ./0/38.wav");
        console.log(`Empty archive: ${EMPTY_ARCHIVE} (${emptySize} bytes)`);
        console.log(`Mute-all archive: ${MUTED_ARCHIVE} (${mutedSize} bytes)`);
    } finally {
        await rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
    }
}

main().catch(error => {
    console.error("BASE VARIANT BUILD ERROR:", error);
    process.exitCode = 1;
});

// merged .bak as comment there before pushing to github to save it 
/*

const {
    cp,
    lstat,
    mkdir,
    mkdtemp,
    readFile,
    rename,
    rm,
    writeFile
} = require("node:fs/promises");
const { spawn } = require("node:child_process");
const { join, resolve, relative, isAbsolute, sep } = require("node:path");
const { tmpdir } = require("node:os");
const { promisify } = require("node:util");
const { execFile } = require("node:child_process");

const execFileAsync = promisify(execFile);
const BASE_DIR = __dirname;
const BASE_MOD = resolve(BASE_DIR, "assets/vierge/Shiny+FriskSoundsOnly");
const CUSTOM_DIR = resolve(BASE_DIR, "assets/custom");
const BASE_ARCHIVE = join(CUSTOM_DIR, "base.mod");
const EMPTY_ARCHIVE = join(CUSTOM_DIR, "base-empty.mod");
const MUTED_ARCHIVE = join(CUSTOM_DIR, "base-muted.mod");

function isAudioEntry(entry) {
    return /\.(?:ogg|mp3|wav)$/i.test(entry);
}

function createSilentWav() {
    const buffer = Buffer.alloc(44);
    buffer.write("RIFF", 0);
    buffer.writeUInt32LE(36, 4);
    buffer.write("WAVE", 8);
    buffer.write("fmt ", 12);
    buffer.writeUInt32LE(16, 16);
    buffer.writeUInt16LE(1, 20);
    buffer.writeUInt16LE(2, 22);
    buffer.writeUInt32LE(44100, 24);
    buffer.writeUInt32LE(176400, 28);
    buffer.writeUInt16LE(4, 32);
    buffer.writeUInt16LE(16, 34);
    buffer.write("data", 36);
    buffer.writeUInt32LE(0, 40);
    return buffer;
}

function safeEntryPath(root, entry) {
    const normalized = entry.replace(/^\.\//, "");
    const target = resolve(root, normalized);
    const rel = relative(root, target);

    if (
        !normalized ||
        normalized.startsWith("/") ||
        rel === ".." ||
        rel.startsWith(`..${sep}`) ||
        isAbsolute(rel)
    ) {
        throw new Error(`Unsafe path in base archive: ${entry}`);
    }

    return target;
}

async function runZip(outputPath, cwd, entries) {
    if (!entries.length) {
        throw new Error("Refusing to create an archive without any files");
    }

    await new Promise((resolvePromise, rejectPromise) => {
        const child = spawn("zip", ["-q", "-0", outputPath, "-@"], {
            cwd,
            stdio: ["pipe", "ignore", "pipe"]
        });

        let stderr = "";
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", chunk => {
            stderr += chunk;
        });

        child.once("error", rejectPromise);
        child.once("close", code => {
            if (code === 0) {
                resolvePromise();
            } else {
                rejectPromise(new Error(`zip failed (${code}): ${stderr.trim()}`));
            }
        });

        child.stdin.on("error", rejectPromise);
        child.stdin.end(`${entries.join("\n")}\n`);
    });
}

async function createArchiveFromEntries(outputPath, cwd, entries) {
    const temporaryPath = `${outputPath}.${process.pid}.tmp`;
    await rm(temporaryPath, { force: true });

    try {
        await runZip(temporaryPath, cwd, entries);
        await execFileAsync("unzip", ["-tq", temporaryPath], {
            timeout: 120000,
            maxBuffer: 2 * 1024 * 1024
        });
        await rename(temporaryPath, outputPath);
    } catch (error) {
        await rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
    }
}

async function main() {
    const baseInfo = await lstat(BASE_ARCHIVE);
    if (!baseInfo.isFile() || baseInfo.isSymbolicLink() || baseInfo.size === 0) {
        throw new Error(`Missing or invalid base archive: ${BASE_ARCHIVE}. Run node build-base.js first.`);
    }

    await mkdir(CUSTOM_DIR, { recursive: true });

    const temporaryRoot = await mkdtemp(join(tmpdir(), "pokechill-base-variants-"));
    const extractedDir = join(temporaryRoot, "extracted");
    const emptyDir = join(temporaryRoot, "empty");
    const mutedDir = join(temporaryRoot, "muted");

    try {
        await mkdir(extractedDir, { recursive: true });
        await execFileAsync("unzip", ["-q", BASE_ARCHIVE, "-d", extractedDir], {
            timeout: 180000,
            maxBuffer: 2 * 1024 * 1024
        });

        const { stdout } = await execFileAsync("unzip", ["-Z1", BASE_ARCHIVE], {
            timeout: 60000,
            maxBuffer: 16 * 1024 * 1024
        });

        const entries = stdout
            .split(/\r?\n/)
            .map(entry => entry.replace(/^\.\//, ""))
            .filter(entry => entry && !entry.endsWith("/"));

        const audioEntries = entries.filter(isAudioEntry);
        const nonAudioEntries = entries.filter(entry => !isAudioEntry(entry));

        if (!nonAudioEntries.some(entry => /(^|\/)info\.xml$/i.test(entry))) {
            throw new Error("The base archive does not contain info.xml");
        }

        if (!audioEntries.length) {
            throw new Error("The base archive contains no audio entries");
        }

        const silencePaths = {
            ogg: join(BASE_MOD, "sounds", "2", "1394.ogg"),
            mp3: join(BASE_MOD, "sounds", "2", "1394.mp3"),
            wav: join(BASE_MOD, "sounds", "2", "1394.wav")
        };

        const [silentOgg, silentMp3] = await Promise.all([
            readFile(silencePaths.ogg),
            readFile(silencePaths.mp3)
        ]);
        const silentWav = await readFile(silencePaths.wav).catch(() => createSilentWav());

        if (!silentOgg.length || !silentMp3.length || !silentWav.length) {
            throw new Error("One or more silent source files are empty");
        }

        await cp(extractedDir, emptyDir, { recursive: true });
        for (const entry of audioEntries) {
            await rm(safeEntryPath(emptyDir, entry), { force: true });
        }

        await cp(extractedDir, mutedDir, { recursive: true });
        for (const entry of audioEntries) {
            const target = safeEntryPath(mutedDir, entry);
            const extension = entry.slice(entry.lastIndexOf(".") + 1).toLowerCase();
            const buffer =
                extension === "ogg" ? silentOgg :
                extension === "mp3" ? silentMp3 :
                silentWav;
            await writeFile(target, buffer);
        }

        await createArchiveFromEntries(
            EMPTY_ARCHIVE,
            emptyDir,
            nonAudioEntries
        );

        await createArchiveFromEntries(
            MUTED_ARCHIVE,
            mutedDir,
            [...nonAudioEntries, ...audioEntries]
        );

        const emptySize = (await lstat(EMPTY_ARCHIVE)).size;
        const mutedSize = (await lstat(MUTED_ARCHIVE)).size;

        console.log("Base variants created and ZIP integrity checked.");
        console.log(`Original audio entries: ${audioEntries.length}`);
        console.log(`Muted audio entries (WAV/OGG/MP3, including cries): ${audioEntries.length}`);
        console.log(`Empty archive: ${EMPTY_ARCHIVE} (${emptySize} bytes)`);
        console.log(`Mute-all archive: ${MUTED_ARCHIVE} (${mutedSize} bytes)`);
        console.log("The keep-all archive contains no audio entries; the mute-all archive replaces every packaged WAV/OGG/MP3 file with silence.");
    } finally {
        await rm(temporaryRoot, { recursive: true, force: true }).catch(() => {});
    }
}

main().catch(error => {
    console.error("BASE VARIANT BUILD ERROR:", error);
    process.exitCode = 1;
});

*/