
const express = require("express");
const helmet = require("helmet");
const dotenv = require("dotenv");
const {
    cp,
    rm,
    access,
    mkdir,
    writeFile,
    readFile,
    readdir,
    lstat,
    mkdtemp,
    rename,
    chmod,
    utimes
} = require("node:fs/promises");
const { constants } = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { join, resolve, relative, isAbsolute, sep } = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { promisify } = require("node:util");

dotenv.config({ path: join(__dirname, ".env") });

const execFileAsync = promisify(execFile);

const app = express();
app.set("trust proxy", "loopback");
app.disable("x-powered-by");

const CORS_ALLOWED_ORIGINS = new Set(
    (process.env.CORS_ALLOWED_ORIGINS || "https://ez.truc-bidule.fr")
        .split(",")
        .map(origin => origin.trim())
        .filter(Boolean)
);

app.use(helmet());
app.use(express.json({ limit: "10kb" }));

app.use((req, res, next) => {
    const origin = req.get("Origin");
    res.vary("Origin");

    if (origin && CORS_ALLOWED_ORIGINS.has(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
    }

    res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Generation-Id");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Max-Age", "600");

    if (req.method === "OPTIONS") {
        if (origin && !CORS_ALLOWED_ORIGINS.has(origin)) {
            return res.sendStatus(403);
        }

        return res.sendStatus(204);
    }

    next();
});

const PORT = process.env.PORT || 3000;

const BASE_DIR = __dirname;

const BASE_MOD = resolve(
    BASE_DIR,
    "assets/vierge/Shiny+FriskSoundsOnly"
);

const BASE_EMPTY_ARCHIVE = resolve(
    BASE_DIR,
    "assets/custom/base-empty.mod"
);

const BASE_MUTED_ARCHIVE = resolve(
    BASE_DIR,
    "assets/custom/base-muted.mod"
);

const BUILDS_DIR = resolve(
    BASE_DIR,
    "assets/custom/builds"
);

const EXPORT_DIR = resolve(
    BASE_DIR,
    "assets/custom/exports"
);

const LOGS_DIR = resolve(
    BASE_DIR,
    "assets/logs"
);

const AUDIO_CACHE_DIR = resolve(
    BASE_DIR,
    "data/audio-cache"
);

const TEST_MOD_PATH = resolve(
    BASE_DIR,
    "private-downloads",
    "testing-sounds.mod"
);

const AUDIO_CACHE_VERSION = "v3-8s-section-22050-mono-vorbis-q4-mp3-96k-pcm-s16le-wav-fade10ms";

// Sound resources observed when using Signal Beam in Unova (sounds/2).
const SIGNAL_BEAM_SOUND_IDS = Object.freeze(["1455", "1450", "1752", "1376", "1380"]);
const AUDIO_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const AUDIO_CACHE_MAX_ENTRIES = 500;
const AUDIO_CACHE_MAX_FILE_BYTES = 2 * 1024 * 1024;
const AUDIO_CACHE_MAX_TOTAL_BYTES = 250 * 1024 * 1024;
const AUDIO_CACHE_MAX_MANIFEST_BYTES = 16 * 1024;
const AUDIO_CACHE_CLEAN_INTERVAL_MS = 6 * 60 * 60 * 1000;
const AUDIO_CACHE_TEMP_TTL_MS = 2 * 60 * 60 * 1000;
const AUDIO_CACHE_LOCK_STALE_MS = 15 * 60 * 1000;
const AUDIO_CACHE_LOCK_WAIT_MS = 330 * 1000;

const MOD_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const MOD_RATE_LIMIT_MAX_REQUESTS = 12;
const MOD_RATE_LIMIT_MAX_IPS = 10000;
const MOD_MAX_ACTIVE_GENERATIONS = 2;
const MOD_MAX_QUEUED_GENERATIONS = 2;

let audioCacheLastCleanup = 0;
let audioCacheCleanupPromise = null;
const modRateLimitBuckets = new Map();
let modRateLimitLastSweep = 0;
let activeModGenerations = 0;
const modGenerationQueue = [];

// MOD_PROGRESS_PATCH_V2
const modGenerationProgress = new Map();
const MOD_PROGRESS_TTL_MS = 30 * 60 * 1000;

function setModProgress(id, progress, stage, status = "processing") {
    if (!id) return;
    const current = modGenerationProgress.get(id);
    if (!current) return;
    const nextProgress = status === "complete"
        ? 100
        : Math.min(99, Math.max(current.progress, Math.round(progress)));
    modGenerationProgress.set(id, {
        progress: nextProgress,
        stage: stage || current.stage,
        status,
        updatedAt: Date.now()
    });
}

function registerModProgress(req, res, next) {
    const generationId = req.get("X-Generation-Id");
    if (!generationId) return next();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(generationId)) {
        return res.status(400).json({ error: "Invalid generation ID" });
    }
    const now = Date.now();
    for (const [id, entry] of modGenerationProgress) {
        if (now - entry.updatedAt > MOD_PROGRESS_TTL_MS) modGenerationProgress.delete(id);
    }
    modGenerationProgress.set(generationId, {
        progress: 0,
        stage: "Waiting for a generation slot...",
        status: "queued",
        updatedAt: now
    });
    req.modProgressId = generationId;
    next();
}

const YOUTUBE_REGEX =
    /^https:\/\/(?:www\.)?(?:youtube\.com\/watch\?v=[A-Za-z0-9_-]{11}.*|youtu\.be\/[A-Za-z0-9_-]{11}.*)$/i;

function isYoutubeUrl(url) {
    if (
        typeof url !== "string" ||
        url.length > 2048
    ) {
        return false;
    }

    try {
        const u = new URL(url);

        if (
            ![
                "youtube.com",
                "www.youtube.com",
                "youtu.be"
            ].includes(
                u.hostname.toLowerCase()
            )
        ) {
            return false;
        }

        return YOUTUBE_REGEX.test(url);
    } catch {
        return false;
    }
}

function normalizeYoutubeUrl(url) {
    try {
        const u = new URL(url);

        let id;

        if (
            u.hostname.toLowerCase() ===
            "youtu.be"
        ) {
            id = u.pathname.slice(1);
        } else {
            id = u.searchParams.get("v");
        }

        if (
            !id ||
            !/^[A-Za-z0-9_-]{11}$/.test(id)
        ) {
            return null;
        }

        return `https://www.youtube.com/watch?v=${id}`;
    } catch {
        return null;
    }
}

async function ensureDir(dir) {
    await mkdir(dir, {
        recursive: true
    });
}

function modRateLimit(req, res, next) {
    const now = Date.now();
    const ip = req.ip || req.socket.remoteAddress || "unknown";

    if (now - modRateLimitLastSweep > 60 * 1000) {
        for (const [key, timestamps] of modRateLimitBuckets) {
            const recent = timestamps.filter(
                timestamp => now - timestamp < MOD_RATE_LIMIT_WINDOW_MS
            );

            if (recent.length) {
                modRateLimitBuckets.set(key, recent);
            } else {
                modRateLimitBuckets.delete(key);
            }
        }

        modRateLimitLastSweep = now;
    }

    let timestamps = modRateLimitBuckets.get(ip) || [];
    timestamps = timestamps.filter(
        timestamp => now - timestamp < MOD_RATE_LIMIT_WINDOW_MS
    );

    if (timestamps.length >= MOD_RATE_LIMIT_MAX_REQUESTS) {
        const retryAfter = Math.max(
            1,
            Math.ceil((timestamps[0] + MOD_RATE_LIMIT_WINDOW_MS - now) / 1000)
        );

        res.setHeader("Retry-After", String(retryAfter));
        return res.status(429).json({
            error: "Too many mod generation requests. Please retry later."
        });
    }

    if (
        !modRateLimitBuckets.has(ip) &&
        modRateLimitBuckets.size >= MOD_RATE_LIMIT_MAX_IPS
    ) {
        return res.status(503).json({
            error: "Mod generation is temporarily busy. Please retry later."
        });
    }

    timestamps.push(now);
    modRateLimitBuckets.set(ip, timestamps);
    next();
}

function startModGeneration(ticket) {
    if (ticket.res.destroyed || ticket.res.writableEnded) {
        return false;
    }

    ticket.granted = true;
    setModProgress(ticket.req.modProgressId, 2, "Starting generation...");
    activeModGenerations++;

    let released = false;
    const release = () => {
        if (released) return;
        released = true;
        activeModGenerations = Math.max(0, activeModGenerations - 1);
        dispatchModGenerationQueue();
    };

    ticket.req.releaseGenerationSlot = release;
    ticket.req.modGenerationWorkComplete = false;

    ticket.res.once("finish", release);
    ticket.res.once("close", () => {
        if (ticket.req.modGenerationWorkComplete) {
            release();
        } else {
            ticket.req.modClientDisconnected = true;
        }
    });

    ticket.next();
    return true;
}

function dispatchModGenerationQueue() {
    while (
        activeModGenerations < MOD_MAX_ACTIVE_GENERATIONS &&
        modGenerationQueue.length > 0
    ) {
        const ticket = modGenerationQueue.shift();
        ticket.res.removeListener("close", ticket.onClose);
        startModGeneration(ticket);
    }
}

function modGenerationLimiter(req, res, next) {
    const ticket = {
        req,
        res,
        next,
        granted: false,
        onClose: null
    };

    if (
        activeModGenerations < MOD_MAX_ACTIVE_GENERATIONS &&
        modGenerationQueue.length === 0
    ) {
        startModGeneration(ticket);
        return;
    }

    if (modGenerationQueue.length >= MOD_MAX_QUEUED_GENERATIONS) {
        res.setHeader("Retry-After", "20");
        return res.status(503).json({
            error: "The mod generation queue is full. Please retry shortly."
        });
    }

    ticket.onClose = () => {
        if (ticket.granted) return;
        const index = modGenerationQueue.indexOf(ticket);
        if (index !== -1) modGenerationQueue.splice(index, 1);
    };

    res.setHeader("Retry-After", "10");
    res.once("close", ticket.onClose);
    modGenerationQueue.push(ticket);
}

async function createUniqueId() {
    await mkdir(BUILDS_DIR, { recursive: true });

    while (true) {
        const id =
            Date.now().toString();

        const buildDir =
            join(BUILDS_DIR, id);

        try {
            await mkdir(buildDir);

            return {
                id,
                buildDir
            };
        } catch (error) {
            if (error.code !== "EEXIST") {
                throw error;
            }

            await new Promise(
                resolve =>
                    setTimeout(resolve, 1)
            );
        }
    }
}

async function writeLog(id, data) {
    const logPath =
        join(
            LOGS_DIR,
            `${id}.json`
        );

    await writeFile(
        logPath,
        JSON.stringify(
            data,
            null,
            2
        ),
        {
            encoding: "utf8",
            flag: "wx"
        }
    );
}

async function readLogs() {
    await ensureDir(LOGS_DIR);

    const files =
        await readdir(
            LOGS_DIR,
            {
                withFileTypes: true
            }
        );

    const jsonFiles =
        files
            .filter(
                file =>
                    file.isFile() &&
                    file.name.endsWith(".json")
            )
            .map(
                file =>
                    file.name
            );

    const logs = [];

    for (const file of jsonFiles) {
        try {
            const filePath =
                join(
                    LOGS_DIR,
                    file
                );

            const content =
                await readFile(
                    filePath,
                    "utf8"
                );

            const data =
                JSON.parse(content);

            logs.push(data);
        } catch (error) {
            console.error(
                `Unable to read log ${file}:`,
                error.message
            );
        }
    }

    return logs;
}


function getYoutubeVideoId(url) {
    const normalized = normalizeYoutubeUrl(url);

    if (!normalized) {
        throw new Error("Invalid YouTube URL for audio cache");
    }

    return new URL(normalized).searchParams.get("v");
}

function sha256(data) {
    return createHash("sha256").update(data).digest("hex");
}

function getAudioCacheKey(videoId) {
    return sha256(`${AUDIO_CACHE_VERSION}:${videoId}`);
}

async function ensureAudioCacheDirectory() {
    await mkdir(AUDIO_CACHE_DIR, {
        recursive: true,
        mode: 0o700
    });

    const rootInfo = await lstat(AUDIO_CACHE_DIR);

    if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
        throw new Error("Audio cache path is not a private directory");
    }

    await chmod(AUDIO_CACHE_DIR, 0o700);
}

async function readAudioCacheEntry(cacheDir, videoId) {
    try {
        const dirInfo = await lstat(cacheDir);

        if (!dirInfo.isDirectory() || dirInfo.isSymbolicLink()) {
            return null;
        }

        const oggPath = join(cacheDir, "audio.ogg");
        const mp3Path = join(cacheDir, "audio.mp3");
        const wavPath = join(cacheDir, "audio.wav");
        const manifestPath = join(cacheDir, "manifest.json");

        const [oggInfo, mp3Info, wavInfo, manifestInfo] = await Promise.all([
            lstat(oggPath),
            lstat(mp3Path),
            lstat(wavPath),
            lstat(manifestPath)
        ]);

        if (
            !oggInfo.isFile() || oggInfo.isSymbolicLink() ||
            oggInfo.size === 0 || oggInfo.size > AUDIO_CACHE_MAX_FILE_BYTES ||
            !mp3Info.isFile() || mp3Info.isSymbolicLink() ||
            mp3Info.size === 0 || mp3Info.size > AUDIO_CACHE_MAX_FILE_BYTES ||
            !wavInfo.isFile() || wavInfo.isSymbolicLink() ||
            wavInfo.size === 0 || wavInfo.size > AUDIO_CACHE_MAX_FILE_BYTES ||
            !manifestInfo.isFile() || manifestInfo.isSymbolicLink() ||
            manifestInfo.size === 0 || manifestInfo.size > AUDIO_CACHE_MAX_MANIFEST_BYTES
        ) {
            return null;
        }

        const [oggBuffer, mp3Buffer, wavBuffer, manifestBuffer] = await Promise.all([
            readFile(oggPath),
            readFile(mp3Path),
            readFile(wavPath),
            readFile(manifestPath)
        ]);

        const manifest = JSON.parse(manifestBuffer.toString("utf8"));

        if (
            manifest.version !== AUDIO_CACHE_VERSION ||
            manifest.videoId !== videoId ||
            manifest.oggSize !== oggBuffer.length ||
            manifest.mp3Size !== mp3Buffer.length ||
            manifest.wavSize !== wavBuffer.length ||
            manifest.oggSha256 !== sha256(oggBuffer) ||
            manifest.mp3Sha256 !== sha256(mp3Buffer) ||
            manifest.wavSha256 !== sha256(wavBuffer)
        ) {
            return null;
        }

        return {
            oggPath,
            mp3Path,
            wavPath,
            title: typeof manifest.title === "string" ? manifest.title : null
        };
    } catch {
        return null;
    }
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function runYtDlpWithProgress(args, onProgress, timeoutMs = 180000) {
    return new Promise((resolve, reject) => {
        const child = spawn("yt-dlp", args, { stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "";
        let stderr = "";
        let lineBuffer = "";
        let settled = false;
        let timedOut = false;

        const fail = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(error);
        };

        const parseProgress = line => {
            const match = line.match(/(\d+(?:\.\d+)?)%\s+of\b/i);
            if (!match) return;
            const percentage = Math.max(0, Math.min(100, Number(match[1])));
            if (Number.isFinite(percentage)) onProgress?.(percentage);
        };

        const timeout = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);

        child.stdout.on("data", chunk => {
            stdout += chunk.toString();
            if (stdout.length > 1024 * 1024) {
                child.kill("SIGKILL");
                fail(new Error("yt-dlp output exceeded the allowed size"));
            }
        });

        child.stderr.on("data", chunk => {
            const value = chunk.toString();
            stderr = (stderr + value).slice(-1024 * 1024);
            lineBuffer += value;
            const lines = lineBuffer.split(/[\r\n]+/);
            lineBuffer = lines.pop() || "";
            for (const line of lines) parseProgress(line);
            parseProgress(lineBuffer);
        });

        child.once("error", fail);
        child.once("close", (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (timedOut) return reject(new Error("yt-dlp timed out while downloading audio"));
            if (code !== 0) {
                const error = new Error("yt-dlp exited with code " + (code ?? signal ?? "unknown") + ": " + stderr.trim().slice(-4000));
                error.code = "YTDLP_FAILED";
                return reject(error);
            }
            resolve({ stdout, stderr });
        });
    });
}

async function acquireAudioCacheLock(cacheKey, waitMs = AUDIO_CACHE_LOCK_WAIT_MS) {
    await ensureAudioCacheDirectory();

    const lockDir = join(AUDIO_CACHE_DIR, `${cacheKey}.lock`);
    const ownerPath = join(lockDir, "owner.json");
    const token = randomUUID();
    const deadline = Date.now() + waitMs;

    while (true) {
        let created = false;

        try {
            await mkdir(lockDir, { mode: 0o700 });
            created = true;

            await writeFile(
                ownerPath,
                JSON.stringify({
                    pid: process.pid,
                    token,
                    createdAt: Date.now()
                }),
                { encoding: "utf8", flag: "wx", mode: 0o600 }
            );

            return async () => {
                try {
                    const owner = JSON.parse(await readFile(ownerPath, "utf8"));
                    if (owner.token === token) {
                        await rm(lockDir, { recursive: true, force: true });
                    }
                } catch {
                    // Do not remove a lock whose ownership cannot be confirmed.
                }
            };
        } catch (error) {
            if (created) {
                await rm(lockDir, { recursive: true, force: true }).catch(() => {});
                throw error;
            }

            if (error.code !== "EEXIST") {
                throw error;
            }
        }

        const lockInfo = await lstat(lockDir).catch(() => null);

        if (
            lockInfo &&
            lockInfo.isDirectory() &&
            !lockInfo.isSymbolicLink()
        ) {
            const lockAge = Date.now() - lockInfo.mtimeMs;
            let owner = null;

            try {
                owner = JSON.parse(await readFile(ownerPath, "utf8"));
            } catch {
                owner = null;
            }

            let ownerAlive = false;

            if (Number.isInteger(owner?.pid) && owner.pid > 0) {
                try {
                    process.kill(owner.pid, 0);
                    ownerAlive = true;
                } catch (error) {
                    ownerAlive = error.code === "EPERM";
                }
            }

            const ownerMissingTooLong = !owner && lockAge > 30 * 1000;
            const ownerProcessGone = owner && !ownerAlive;
            const lockExceededMaximumLifetime = lockAge > AUDIO_CACHE_LOCK_STALE_MS;

            if (
                ownerMissingTooLong ||
                ownerProcessGone ||
                lockExceededMaximumLifetime
            ) {
                await rm(lockDir, { recursive: true, force: true }).catch(() => {});
                continue;
            }
        }

        if (Date.now() >= deadline) {
            const error = new Error("Audio cache entry is busy; retry the request");
            error.code = "AUDIO_CACHE_LOCK_TIMEOUT";
            throw error;
        }

        await sleep(100);
    }
}

async function tryAcquireAudioCacheLock(cacheKey) {
    try {
        return await acquireAudioCacheLock(cacheKey, 0);
    } catch (error) {
        if (error.code === "AUDIO_CACHE_LOCK_TIMEOUT") return null;
        throw error;
    }
}

async function cleanupAudioCache() {
    if (audioCacheCleanupPromise) {
        return audioCacheCleanupPromise;
    }

    if (Date.now() - audioCacheLastCleanup < AUDIO_CACHE_CLEAN_INTERVAL_MS) {
        return;
    }

    audioCacheCleanupPromise = (async () => {
        await ensureAudioCacheDirectory();

        const now = Date.now();
        const entries = await readdir(AUDIO_CACHE_DIR, {
            withFileTypes: true
        });

        const validEntries = [];

        for (const entry of entries) {
            const entryPath = join(AUDIO_CACHE_DIR, entry.name);

            if (
                entry.isDirectory() &&
                /^[a-f0-9]{64}-tmp-/.test(entry.name)
            ) {
                const info = await lstat(entryPath).catch(() => null);

                if (
                    info &&
                    info.isDirectory() &&
                    !info.isSymbolicLink() &&
                    now - info.mtimeMs > AUDIO_CACHE_TEMP_TTL_MS
                ) {
                    await rm(entryPath, { recursive: true, force: true });
                }

                continue;
            }

            if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) {
                continue;
            }

            const info = await lstat(entryPath).catch(() => null);

            if (!info || !info.isDirectory() || info.isSymbolicLink()) {
                continue;
            }

            const [oggInfo, mp3Info, wavInfo] = await Promise.all([
                lstat(join(entryPath, "audio.ogg")).catch(() => null),
                lstat(join(entryPath, "audio.mp3")).catch(() => null),
                lstat(join(entryPath, "audio.wav")).catch(() => null)
            ]);

            const filesSafe =
                oggInfo?.isFile() && !oggInfo.isSymbolicLink() &&
                mp3Info?.isFile() && !mp3Info.isSymbolicLink() &&
                wavInfo?.isFile() && !wavInfo.isSymbolicLink() &&
                oggInfo.size > 0 && mp3Info.size > 0 && wavInfo.size > 0 &&
                oggInfo.size <= AUDIO_CACHE_MAX_FILE_BYTES &&
                mp3Info.size <= AUDIO_CACHE_MAX_FILE_BYTES &&
                wavInfo.size <= AUDIO_CACHE_MAX_FILE_BYTES;

            validEntries.push({
                key: entry.name,
                path: entryPath,
                mtimeMs: info.mtimeMs,
                sizeBytes: filesSafe ? oggInfo.size + mp3Info.size + wavInfo.size : 0,
                corruptFiles: !filesSafe,
                shouldPrune: false
            });
        }

        validEntries.sort((a, b) => b.mtimeMs - a.mtimeMs);

        let keptCount = 0;
        let keptBytes = 0;

        for (const entry of validEntries) {
            const expired = now - entry.mtimeMs > AUDIO_CACHE_TTL_MS;
            const overCount = keptCount >= AUDIO_CACHE_MAX_ENTRIES;
            const overBytes = keptBytes + entry.sizeBytes > AUDIO_CACHE_MAX_TOTAL_BYTES;

            if (expired || entry.corruptFiles || overCount || overBytes) {
                entry.shouldPrune = true;
                continue;
            }

            keptCount++;
            keptBytes += entry.sizeBytes;
        }

        for (const entry of validEntries) {
            if (!entry.shouldPrune) continue;

            const release = await tryAcquireAudioCacheLock(entry.key);
            if (!release) continue;

            try {
                const currentInfo = await lstat(entry.path).catch(() => null);
                if (
                    !currentInfo ||
                    !currentInfo.isDirectory() ||
                    currentInfo.isSymbolicLink()
                ) {
                    continue;
                }

                const currentOgg = await lstat(join(entry.path, "audio.ogg")).catch(() => null);
                const currentMp3 = await lstat(join(entry.path, "audio.mp3")).catch(() => null);
                const currentWav = await lstat(join(entry.path, "audio.wav")).catch(() => null);
                const currentFilesSafe =
                    currentOgg?.isFile() && !currentOgg.isSymbolicLink() &&
                    currentMp3?.isFile() && !currentMp3.isSymbolicLink() &&
                    currentWav?.isFile() && !currentWav.isSymbolicLink() &&
                    currentOgg.size > 0 && currentMp3.size > 0 && currentWav.size > 0 &&
                    currentOgg.size <= AUDIO_CACHE_MAX_FILE_BYTES &&
                    currentMp3.size <= AUDIO_CACHE_MAX_FILE_BYTES &&
                    currentWav.size <= AUDIO_CACHE_MAX_FILE_BYTES;
                const currentSize = currentFilesSafe
                    ? currentOgg.size + currentMp3.size + currentWav.size
                    : 0;

                const expired = now - currentInfo.mtimeMs > AUDIO_CACHE_TTL_MS;
                const unchangedAndOverLimit =
                    currentInfo.mtimeMs <= entry.mtimeMs + 1000 &&
                    (entry.corruptFiles || entry.shouldPrune) &&
                    (currentSize === entry.sizeBytes || entry.corruptFiles);

                if (expired || unchangedAndOverLimit) {
                    await rm(entry.path, { recursive: true, force: true });
                }
            } finally {
                await release();
            }
        }
    })();

    try {
        await audioCacheCleanupPromise;
        audioCacheLastCleanup = Date.now();
    } finally {
        audioCacheCleanupPromise = null;
    }
}

function runFfmpegWithProgress(args, totalDurationSeconds, onProgress, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
        const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
        let stderr = "";
        let lineBuffer = "";
        let settled = false;
        let timedOut = false;
        const fail = error => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            reject(error);
        };
        const parseLine = line => {
            const match = line.match(/^out_time_ms=(-?\d+)/);
            if (!match) return;
            const timeUs = Math.max(0, Number(match[1]));
            const percentage = Math.max(0, Math.min(100, timeUs / (totalDurationSeconds * 1000000) * 100));
            if (Number.isFinite(percentage)) onProgress?.(percentage);
        };
        const timeout = setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
        }, timeoutMs);
        child.stdout.on("data", chunk => {
            lineBuffer += chunk.toString();
            const lines = lineBuffer.split(/[\r\n]+/);
            lineBuffer = lines.pop() || "";
            for (const line of lines) parseLine(line);
        });
        child.stderr.on("data", chunk => {
            stderr = (stderr + chunk.toString()).slice(-1024 * 1024);
        });
        child.once("error", fail);
        child.once("close", (code, signal) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeout);
            if (timedOut) return reject(new Error("ffmpeg timed out while converting audio"));
            if (code !== 0) {
                const error = new Error("ffmpeg exited with code " + (code ?? signal ?? "unknown") + ": " + stderr.trim().slice(-4000));
                error.code = "FFMPEG_FAILED";
                return reject(error);
            }
            onProgress?.(100);
            resolve();
        });
    });
}

async function createAudioCacheEntry(url, videoId, cacheKey, onProgress) {

    // The caller must hold the per-video filesystem lock.
    const cacheDir = join(AUDIO_CACHE_DIR, cacheKey);
    const existing = await readAudioCacheEntry(cacheDir, videoId);

    if (existing) {
        return existing;
    }

    await rm(cacheDir, { recursive: true, force: true });

    const temporaryDir = await mkdtemp(
        join(AUDIO_CACHE_DIR, `${cacheKey}-tmp-`)
    );

    let downloadedPath = null;

    try {
        const ytDlpStartedAt = Date.now();
        const titlePath = join(temporaryDir, "title.txt");
        onProgress?.(5, "Starting YouTube audio download...");

        const { stdout } = await runYtDlpWithProgress([
            "--ignore-config",
            "--no-playlist",
            "--no-warnings",
            "--newline",
            "--socket-timeout",
            "20",
            "--retries",
            "2",
            "--fragment-retries",
            "2",
            "--download-sections",
            "*00:00:00-00:00:08",
            "--print",
            "after_move:filepath",
            "--print-to-file",
            "after_move:%(title)s",
            titlePath,
            "-f",
            "bestaudio/best",
            "-o",
            join(temporaryDir, "source.%(ext)s"),
            url
        ], percentage => {
            onProgress?.(8 + percentage * 0.42, "Downloading YouTube audio... " + Math.round(percentage) + "%");
        }, 180000);

        downloadedPath = resolve(stdout.trim().split(/\r?\n/).filter(Boolean).pop() || "");
        const title = await readFile(titlePath, "utf8")
            .then(value => value.trim() || null)
            .catch(() => null);

        console.log(
            `MOD TIMING YT-DLP (8s section): ${Date.now() - ytDlpStartedAt}ms`
        );

        if (!downloadedPath || downloadedPath === resolve(".")) {
            throw new Error("yt-dlp did not return an audio path");
        }

        const pathFromTemporaryDir = relative(temporaryDir, downloadedPath);

        if (
            !pathFromTemporaryDir ||
            pathFromTemporaryDir === ".." ||
            pathFromTemporaryDir.startsWith(`..${sep}`) ||
            isAbsolute(pathFromTemporaryDir)
        ) {
            throw new Error("yt-dlp returned a path outside the temporary directory");
        }

        const downloadedInfo = await lstat(downloadedPath);
        if (
            !downloadedInfo.isFile() ||
            downloadedInfo.isSymbolicLink() ||
            downloadedInfo.size === 0
        ) {
            throw new Error("yt-dlp output is not a valid regular audio file");
        }

        const { stdout: durationOutput } = await execFileAsync("ffprobe", [
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            downloadedPath
        ], { timeout: 15000, maxBuffer: 1024 * 1024 });
        const parsedDuration = Number(durationOutput.trim());
        const sourceDurationSeconds = Number.isFinite(parsedDuration) && parsedDuration > 0
            ? parsedDuration
            : 8;
        onProgress?.(53, "Converting audio formats...");
        const oggPath = join(temporaryDir, "audio.ogg");
        const mp3Path = join(temporaryDir, "audio.mp3");
        const wavPath = join(temporaryDir, "audio.wav");
        const ffmpegStartedAt = Date.now();

        await runFfmpegWithProgress([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-progress",
            "pipe:1",
            "-nostats",
            "-y",
            "-i",
            downloadedPath,
            "-filter_complex",
            "[0:a:0]atrim=duration=8,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.01,aresample=22050,aformat=channel_layouts=mono,asplit=3[ogg][mp3][wav]",
            "-map",
            "[ogg]",
            "-c:a",
            "libvorbis",
            "-q:a",
            "4",
            oggPath,
            "-map",
            "[mp3]",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "96k",
            mp3Path,
            "-map",
            "[wav]",
            "-c:a",
            "pcm_s16le",
            wavPath
        ], sourceDurationSeconds, percentage => {
            onProgress?.(53 + percentage * 0.31, "Converting audio formats... " + Math.round(percentage) + "%");
        }, 120000);

        console.log(
            `MOD TIMING FFMPEG: ${Date.now() - ffmpegStartedAt}ms`
        );
        onProgress?.(84, "Audio conversion complete; saving cached files...");

        await rm(downloadedPath, { force: true });
        downloadedPath = null;

        const [oggBuffer, mp3Buffer, wavBuffer] = await Promise.all([
            readFile(oggPath),
            readFile(mp3Path),
            readFile(wavPath)
        ]);

        if (
            oggBuffer.length === 0 ||
            mp3Buffer.length === 0 ||
            wavBuffer.length === 0 ||
            oggBuffer.length > AUDIO_CACHE_MAX_FILE_BYTES ||
            mp3Buffer.length > AUDIO_CACHE_MAX_FILE_BYTES ||
            wavBuffer.length > AUDIO_CACHE_MAX_FILE_BYTES
        ) {
            throw new Error("FFmpeg generated invalid or oversized cached audio");
        }

        const manifest = {
            version: AUDIO_CACHE_VERSION,
            videoId,
            title,
            createdAt: new Date().toISOString(),
            oggSize: oggBuffer.length,
            mp3Size: mp3Buffer.length,
            wavSize: wavBuffer.length,
            oggSha256: sha256(oggBuffer),
            mp3Sha256: sha256(mp3Buffer),
            wavSha256: sha256(wavBuffer)
        };

        await writeFile(
            join(temporaryDir, "manifest.json"),
            JSON.stringify(manifest),
            { encoding: "utf8", flag: "wx", mode: 0o600 }
        );

        await Promise.all([
            chmod(oggPath, 0o600),
            chmod(mp3Path, 0o600),
            chmod(wavPath, 0o600),
            chmod(join(temporaryDir, "manifest.json"), 0o600)
        ]);
        await chmod(temporaryDir, 0o700);

        await rename(temporaryDir, cacheDir);

        const createdEntry = await readAudioCacheEntry(cacheDir, videoId);

        if (!createdEntry) {
            await rm(cacheDir, { recursive: true, force: true });
            throw new Error("New audio cache entry failed integrity validation");
        }

        console.log(`MOD AUDIO CACHE CREATED: ${videoId}`);
        onProgress?.(100, "Audio cache ready...");
        return createdEntry;
    } finally {
        if (downloadedPath) {
            await rm(downloadedPath, { force: true }).catch(() => {});
        }

        await rm(temporaryDir, {
            recursive: true,
            force: true
        }).catch(() => {});
    }
}

async function downloadAndProcessYoutube(
    url,
    outputBase,
    prefix,
    onProgress
) {
    const videoId = getYoutubeVideoId(url);
    const cacheKey = getAudioCacheKey(videoId);
    const cacheDir = join(AUDIO_CACHE_DIR, cacheKey);
    const startedAt = Date.now();

    onProgress?.(1, "Checking " + prefix + " audio cache...");

    // Cleanup runs in the background so it does not add latency to generation.
    void cleanupAudioCache().catch(error => {
        console.warn("AUDIO CACHE CLEANUP ERROR:", error.message);
    });

    onProgress?.(3, "Waiting for " + prefix + " audio preparation...");
    const release = await acquireAudioCacheLock(cacheKey);

    try {
        let entry = await readAudioCacheEntry(cacheDir, videoId);
        let cacheStatus = "HIT";

        if (!entry) {
            cacheStatus = "MISS";
            entry = await createAudioCacheEntry(url, videoId, cacheKey, onProgress);
        } else {
            onProgress?.(88, "Reusing cached " + prefix + " audio...");
        }

        onProgress?.(95, "Copying " + prefix + " audio files...");
        await Promise.all([
            cp(entry.oggPath, `${outputBase}.ogg`),
            cp(entry.mp3Path, `${outputBase}.mp3`),
            cp(entry.wavPath, `${outputBase}.wav`)
        ]);

        await utimes(cacheDir, new Date(), new Date()).catch(() => {});

        console.log(
            `MOD AUDIO CACHE ${cacheStatus} ${prefix}: ${videoId} (${Date.now() - startedAt}ms)`
        );

        onProgress?.(100, prefix.charAt(0).toUpperCase() + prefix.slice(1) + " audio ready...");
        return {
            title: entry.title,
            cacheHit: cacheStatus === "HIT"
        };
    } finally {
        await release();
    }
}

async function copyAudioPair(sourceBase, targetBase) {
    await Promise.all([
        cp(`${sourceBase}.ogg`, `${targetBase}.ogg`),
        cp(`${sourceBase}.mp3`, `${targetBase}.mp3`),
        cp(`${sourceBase}.wav`, `${targetBase}.wav`)
    ]);
}

const SHINY_SHARED_SEGMENT_SECONDS = 0.56;
const SHINY_AUDIO_SAMPLE_RATE = 22050;
const SHINY_SHARED_SEGMENT_SAMPLES = Math.round(
    SHINY_SHARED_SEGMENT_SECONDS * SHINY_AUDIO_SAMPLE_RATE
);

async function splitShinyAudio(sourceBase, prefixBase, tailBase) {
    const filter = [
        "[0:a]asplit=2[prefixIn][tailIn]",
        `[prefixIn]atrim=end_sample=${SHINY_SHARED_SEGMENT_SAMPLES},asetpts=PTS-STARTPTS,asplit=3[prefixOgg][prefixMp3][prefixWav]`,
        `[tailIn]atrim=start_sample=${SHINY_SHARED_SEGMENT_SAMPLES},asetpts=PTS-STARTPTS,apad=whole_len=1,asplit=3[tailOgg][tailMp3][tailWav]`
    ].join(";");

    await execFileAsync("ffmpeg", [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        `${sourceBase}.wav`,
        "-filter_complex",
        filter,
        "-map",
        "[prefixOgg]",
        "-c:a",
        "libvorbis",
        "-q:a",
        "4",
        `${prefixBase}.ogg`,
        "-map",
        "[prefixMp3]",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
        `${prefixBase}.mp3`,
        "-map",
        "[prefixWav]",
        "-c:a",
        "pcm_s16le",
        `${prefixBase}.wav`,
        "-map",
        "[tailOgg]",
        "-c:a",
        "libvorbis",
        "-q:a",
        "4",
        `${tailBase}.ogg`,
        "-map",
        "[tailMp3]",
        "-c:a",
        "libmp3lame",
        "-b:a",
        "96k",
        `${tailBase}.mp3`,
        "-map",
        "[tailWav]",
        "-c:a",
        "pcm_s16le",
        `${tailBase}.wav`
    ], {
        timeout: 120000,
        maxBuffer: 1024 * 1024
    });
}

app.get("/api/mod-progress/:id", (req, res) => {
    const id = req.params.id;
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)) {
        return res.status(400).json({ error: "Invalid generation ID" });
    }
    const entry = modGenerationProgress.get(id);
    if (!entry || Date.now() - entry.updatedAt > MOD_PROGRESS_TTL_MS) {
        modGenerationProgress.delete(id);
        return res.status(404).json({ error: "Generation progress not found" });
    }
    res.setHeader("Cache-Control", "no-store");
    return res.json(entry);
});

app.post(
    "/api/mod",
    registerModProgress,
    modRateLimit,
    modGenerationLimiter,
    async (req, res) => {
        const {
            url,
            shinyMode = "default",
            friskMode = "default",
            friskUrl,
            allSoundsMode = "keep",
            signalBeamMode = "keep"
        } = req.body ?? {};

        const requestStartedAt = Date.now();
        setModProgress(req.modProgressId, 5, "Validating generation settings...");

        console.log(
            "MOD REQUEST:",
            {
                url,
                allSoundsMode,
                shinyMode,
                friskMode,
                friskUrl,
                signalBeamMode
            }
        );

        if (
            ![
                "default",
                "silence",
                "custom"
            ].includes(shinyMode)
        ) {
            return res.status(400).json({
                error: "Invalid shiny mode"
            });
        }

        if (
            ![
                "default",
                "silence",
                "custom"
            ].includes(friskMode)
        ) {
            return res.status(400).json({
                error: "Invalid frisk mode"
            });
        }

        if (!["keep", "mute"].includes(allSoundsMode)) {
            return res.status(400).json({
                error: "Invalid all sounds mode"
            });
        }

        if (!["keep", "mute"].includes(signalBeamMode)) {
            return res.status(400).json({
                error: "Invalid Signal Beam mode"
            });
        }

        const shinyUrl = url;

        if (shinyMode === "custom") {
            if (!isYoutubeUrl(shinyUrl)) {
                return res.status(400).json({
                    error:
                        "Invalid Shiny YouTube URL"
                });
            }
        }

        if (friskMode === "custom") {
            if (!isYoutubeUrl(friskUrl)) {
                return res.status(400).json({
                    error:
                        "Invalid Frisk YouTube URL"
                });
            }
        }

        let shinyYoutube = null;
        let friskYoutube = null;

        const canonicalShinyUrl =
            shinyMode === "custom"
                ? normalizeYoutubeUrl(
                      shinyUrl
                  )
                : null;

        const canonicalFriskUrl =
            friskMode === "custom"
                ? normalizeYoutubeUrl(
                      friskUrl
                  )
                : null;

        if (
            shinyMode === "custom" &&
            !canonicalShinyUrl
        ) {
            return res.status(400).json({
                error:
                    "Invalid Shiny YouTube URL"
            });
        }

        if (
            friskMode === "custom" &&
            !canonicalFriskUrl
        ) {
            return res.status(400).json({
                error:
                    "Invalid Frisk YouTube URL"
            });
        }

        let modId;
        let buildDir;
        let modPath;
        let exportReady = false;

        try {
            const generated =
                await createUniqueId();

            modId =
                generated.id;

            buildDir =
                generated.buildDir;
            setModProgress(req.modProgressId, 10, "Preparing mod workspace...");

            await ensureDir(
                EXPORT_DIR
            );

            await ensureDir(
                LOGS_DIR
            );

            modPath = join(
                EXPORT_DIR,
                `${modId}.mod`
            );

            const selectedBaseArchive =
                allSoundsMode === "mute"
                    ? BASE_MUTED_ARCHIVE
                    : BASE_EMPTY_ARCHIVE;

            const baseCopyStartedAt = Date.now();

            await cp(selectedBaseArchive, modPath);

            console.log(
                `MOD TIMING BASE ARCHIVE COPY (${allSoundsMode}): ${Date.now() - baseCopyStartedAt}ms`
            );

            setModProgress(req.modProgressId, 18, "Preparing sound overrides...");
            const sfxDir = join(buildDir, "sounds", "2");
            await mkdir(sfxDir, { recursive: true });

            const overrideEntries = new Set();
            const waveResourceEntries = new Set();
            const waveResourceRemovals = new Set();
            const addAudioPairEntries = baseName => {
                overrideEntries.add(`sounds/2/${baseName}.ogg`);
                overrideEntries.add(`sounds/2/${baseName}.mp3`);
                overrideEntries.add(`sounds/2/${baseName}.wav`);
                waveResourceEntries.add(`./2/${baseName}.wav`);
            };

            const silentSource = join(BASE_MOD, "sounds", "2", "1394");

            // Signal Beam is an independent category. The "other sounds" mute
            // must not override its dedicated Keep/Mute setting.
            if (signalBeamMode === "mute") {
                await Promise.all(
                    SIGNAL_BEAM_SOUND_IDS.map(id =>
                        copyAudioPair(silentSource, join(sfxDir, id))
                    )
                );

                for (const id of SIGNAL_BEAM_SOUND_IDS) {
                    addAudioPairEntries(id);
                }

                console.log(
                    `MOD SIGNAL BEAM MUTED: ${SIGNAL_BEAM_SOUND_IDS.join(", ")}`
                );
            } else if (allSoundsMode === "mute") {
                // The selected base archive is globally silent. Restore the
                // original Signal Beam resources from vierge/ so Keep remains
                // effective even while all other packaged sounds are muted.
                const silentBuffers = {
                    ogg: await readFile(`${silentSource}.ogg`),
                    mp3: await readFile(`${silentSource}.mp3`),
                    wav: await readFile(`${silentSource}.wav`)
                };
                const archiveListing = await execFileAsync(
                    "unzip",
                    ["-Z1", modPath],
                    { timeout: 60000, maxBuffer: 16 * 1024 * 1024 }
                );
                const archiveEntries = new Set(
                    archiveListing.stdout
                        .split(/\r?\n/)
                        .filter(Boolean)
                        .map(entry => entry.replace(/^\.\//, ""))
                );
                const entriesToRemove = new Set();
                let restoredCount = 0;
                const extensions = ["ogg", "mp3", "wav"];

                for (const id of SIGNAL_BEAM_SOUND_IDS) {
                    for (const extension of extensions) {
                        const entry = `sounds/2/${id}.${extension}`;
                        const sourcePath = join(BASE_MOD, "sounds", "2", `${id}.${extension}`);
                        const targetPath = join(sfxDir, `${id}.${extension}`);
                        const sourceInfo = await lstat(sourcePath).catch(error => {
                            if (error.code === "ENOENT") return null;
                            throw error;
                        });

                        if (
                            !sourceInfo ||
                            !sourceInfo.isFile() ||
                            sourceInfo.isSymbolicLink() ||
                            sourceInfo.size === 0
                        ) {
                            if (archiveEntries.has(entry)) entriesToRemove.add(entry);
                            if (extension === "wav") waveResourceRemovals.add(`2/${id}.wav`);
                            continue;
                        }

                        const sourceBuffer = await readFile(sourcePath);
                        if (sourceBuffer.equals(silentBuffers[extension])) {
                            if (archiveEntries.has(entry)) entriesToRemove.add(entry);
                            if (extension === "wav") waveResourceRemovals.add(`2/${id}.wav`);
                            continue;
                        }

                        await cp(sourcePath, targetPath);
                        overrideEntries.add(entry);
                        restoredCount++;
                        if (extension === "wav") waveResourceEntries.add(`./2/${id}.wav`);
                    }
                }

                if (entriesToRemove.size > 0) {
                    await execFileAsync(
                        "zip",
                        ["-q", "-d", modPath, ...entriesToRemove],
                        { timeout: 60000, maxBuffer: 1024 * 1024 }
                    );
                }

                console.log(
                    `MOD SIGNAL BEAM PRESERVED: restored ${restoredCount} original files; ${entriesToRemove.size} muted/missing entries removed (${SIGNAL_BEAM_SOUND_IDS.join(", ")})`
                );
            }

            const muteShinySounds =
                shinyMode === "silence" ||
                (allSoundsMode === "mute" && shinyMode === "default");

            if (muteShinySounds) {
                // The shiny trigger is split into three resources:
                // 1556 = common opening, 1554 = normal shiny ending,
                // 2060 = secret/square shiny ending.
                await Promise.all([
                    copyAudioPair(silentSource, join(sfxDir, "1556")),
                    copyAudioPair(silentSource, join(sfxDir, "1554")),
                    copyAudioPair(silentSource, join(sfxDir, "2060"))
                ]);

                addAudioPairEntries("1556");
                addAudioPairEntries("1554");
                addAudioPairEntries("2060");
            }

            const muteFriskSounds =
                friskMode === "silence" ||
                (allSoundsMode === "mute" && friskMode === "default");

            if (muteFriskSounds) {
                await copyAudioPair(
                    silentSource,
                    join(sfxDir, "1395")
                );

                addAudioPairEntries("1395");
            }

            const customAudioTasks = [];
            const audioTaskProgress = new Map();
            if (shinyMode === "custom") audioTaskProgress.set("shiny", 0);
            if (friskMode === "custom") audioTaskProgress.set("frisk", 0);

            const reportAudioTaskProgress = (key, progress, stage) => {
                if (audioTaskProgress.size === 0) return;
                const previous = audioTaskProgress.get(key) || 0;
                audioTaskProgress.set(key, Math.max(previous, Math.min(100, progress)));
                const average = [...audioTaskProgress.values()].reduce((total, value) => total + value, 0) / audioTaskProgress.size;
                setModProgress(req.modProgressId, 18 + average * 0.64, stage);
            };

            if (shinyMode === "custom") {
                const shinySourceBase = join(buildDir, "shiny-full");
                const shinyPrefixBase = join(sfxDir, "1556");
                const shinyTailBase = join(sfxDir, "1554");

                // The client cuts the shared shiny opening (1556) at 0.56s.
                // Put the first 0.56s of the custom track there, then let
                // 1554/2060 continue from the exact same sample boundary.
                // This keeps normal and secret shiny playback continuous.
                customAudioTasks.push((async () => {
                    shinyYoutube = await downloadAndProcessYoutube(
                        shinyUrl,
                        shinySourceBase,
                        "shiny",
                        (progress, stage) => reportAudioTaskProgress("shiny", Math.min(90, progress), stage)
                    );

                    await splitShinyAudio(
                        shinySourceBase,
                        shinyPrefixBase,
                        shinyTailBase
                    );

                    await copyAudioPair(
                        shinyTailBase,
                        join(sfxDir, "2060")
                    );
                    reportAudioTaskProgress("shiny", 100, "Shiny audio ready...");
                })());

                addAudioPairEntries("1556");
                addAudioPairEntries("1554");
                addAudioPairEntries("2060");
            }

            if (friskMode === "custom") {
                customAudioTasks.push((async () => {
                    friskYoutube = await downloadAndProcessYoutube(
                        friskUrl,
                        join(sfxDir, "1395"),
                        "frisk",
                        (progress, stage) => reportAudioTaskProgress("frisk", progress, stage)
                    );
                })());

                addAudioPairEntries("1395");
            }

            if (customAudioTasks.length === 0) {
                setModProgress(req.modProgressId, 82, "Finalizing sound settings...");
            }
            await Promise.all(customAudioTasks);
            setModProgress(req.modProgressId, 84, "Sound settings ready...");

            if (waveResourceEntries.size > 0 || waveResourceRemovals.size > 0) {
                const { stdout: existingResourceList } = await execFileAsync(
                    "unzip",
                    ["-p", modPath, "sounds/res.txt"],
                    { timeout: 30000, maxBuffer: 1024 * 1024 }
                );

                const normalizeResource = line =>
                    line.trim().replace(/^\.\//, "");
                const retainedLines = existingResourceList
                    .split(/\r?\n/)
                    .filter(line => line.trim())
                    .filter(line => !waveResourceRemovals.has(normalizeResource(line)));
                const existingLines = new Set(retainedLines.map(normalizeResource));
                const newLines = [...waveResourceEntries].filter(
                    line => !existingLines.has(normalizeResource(line))
                );
                const updatedLines = [...retainedLines, ...newLines];
                const resourceListPath = join(buildDir, "sounds", "res.txt");

                await writeFile(
                    resourceListPath,
                    `${updatedLines.join("\n")}\n`,
                    "utf8"
                );
                overrideEntries.add("sounds/res.txt");
            }

            setModProgress(req.modProgressId, 90, "Packaging your mod archive...");
            if (overrideEntries.size > 0) {
                const zipStartedAt = Date.now();
                const entries = [...overrideEntries];

                await execFileAsync(
                    "zip",
                    [
                        "-q",
                        "-0",
                        modPath,
                        ...entries
                    ],
                    {
                        cwd: buildDir,
                        timeout: 60000,
                        maxBuffer: 1024 * 1024
                    }
                );

                console.log(
                    `MOD TIMING ZIP PATCH: ${Date.now() - zipStartedAt}ms (${entries.length} entries)`
                );
            }

            console.log(
                `MOD TIMING GENERATION COMPLETE: ${Date.now() - requestStartedAt}ms`
            );

            setModProgress(req.modProgressId, 97, "Mod generated; starting download...");
            exportReady = true;

            const log = {
                id: modId,

                allSoundsMode,
                signalBeamMode,

                shinyMode,
                shinyUrl:
                    canonicalShinyUrl,
                shinyTitle:
                    shinyYoutube?.title ??
                    null,

                friskMode,
                friskUrl:
                    canonicalFriskUrl,
                friskTitle:
                    friskYoutube?.title ??
                    null,

                date:
                    new Date().toISOString()
            };

            try {
                await writeLog(modId, log);
                console.log(`MOD GENERATED: ${modId}`);
            } catch (logError) {
                console.error("LOG WRITE ERROR:", logError);
            }

            setModProgress(
                req.modProgressId,
                100,
                "Your mod is ready!",
                "complete"
            );

            return res.json({
                id: modId,
                downloadUrl: `/api/logs/${modId}/mod`
            });

        } catch (error) {

            setModProgress(req.modProgressId, 0, "Generation failed.", "failed");

            console.error(
                "MOD GENERATION ERROR:",
                error
            );

            if (modPath && !exportReady) {
                await rm(modPath, { force: true }).catch(() => {});
            }

            if (!res.headersSent && !res.destroyed) {
                if (error.code === "AUDIO_CACHE_LOCK_TIMEOUT") {
                    res.setHeader("Retry-After", "15");
                    return res.status(503).json({
                        error: "This audio is being prepared by another request. Please retry shortly."
                    });
                }

                return res.status(500).json({
                    error: "Mod generation failed. Please try again later."
                });
            }
        } finally {
            if (buildDir) {
                await rm(
                    buildDir,
                    {
                        recursive: true,
                        force: true
                    }
                ).catch(() => {});
            }

            req.modGenerationWorkComplete = true;

            if (res.destroyed || res.writableFinished) {
                req.releaseGenerationSlot?.();
            }
        }
    }
);

app.get(
    "/api/logs",
    async (req, res) => {
        try {
            const logs =
                await readLogs();

            logs.sort(
                (a, b) =>
                    new Date(b.date) -
                    new Date(a.date)
            );

            const usage =
                new Map();

            for (const log of logs) {
                const entries = [
                    {
                        url:
                            log.shinyUrl,
                        title:
                            log.shinyTitle
                    },
                    {
                        url:
                            log.friskUrl,
                        title:
                            log.friskTitle
                    }
                ];

                for (const entry of entries) {
                    if (!entry.url) {
                        continue;
                    }

                    if (
                        !usage.has(
                            entry.url
                        )
                    ) {
                        usage.set(
                            entry.url,
                            {
                                url:
                                    entry.url,
                                title:
                                    entry.title ||
                                    "Unknown title",
                                count: 0,
                                lastUsed:
                                    log.date
                            }
                        );
                    }

                    const item =
                        usage.get(
                            entry.url
                        );

                    item.count++;

                    if (
                        new Date(
                            log.date
                        ) >
                        new Date(
                            item.lastUsed
                        )
                    ) {
                        item.lastUsed =
                            log.date;
                    }

                    if (
                        (
                            !item.title ||
                            item.title ===
                                "Unknown title"
                        ) &&
                        entry.title
                    ) {
                        item.title =
                            entry.title;
                    }
                }
            }

            const mostUsed =
                [
                    ...usage.values()
                ].sort(
                    (a, b) => {
                        if (
                            b.count !==
                            a.count
                        ) {
                            return (
                                b.count -
                                a.count
                            );
                        }

                        return (
                            new Date(
                                b.lastUsed
                            ) -
                            new Date(
                                a.lastUsed
                            )
                        );
                    }
                );

            return res.json({
                total:
                    logs.length,

                uniqueUrls:
                    mostUsed.length,

                latest:
                    logs,

                mostUsed
            });
        } catch (error) {
            console.error(
                "LOGS READ ERROR:",
                error
            );

            return res.status(500).json({
                error:
                    error.message
            });
        }
    }
);

app.get(
    "/api/logs/:id",
    async (req, res) => {
        const { id } =
            req.params;

        if (
            !/^\d+$/.test(id)
        ) {
            return res.status(400).json({
                error:
                    "Invalid log ID"
            });
        }

        try {
            const logPath =
                join(
                    LOGS_DIR,
                    `${id}.json`
                );

            const content =
                await readFile(
                    logPath,
                    "utf8"
                );

            return res.json(
                JSON.parse(
                    content
                )
            );
        } catch (error) {
            if (
                error.code ===
                "ENOENT"
            ) {
                return res.status(404).json({
                    error:
                        "Log not found"
                });
            }

            console.error(
                "LOG READ ERROR:",
                error
            );

            return res.status(500).json({
                error:
                    error.message
            });
        }
    }
);

app.get(
    "/api/logs/:id/mod",
    async (req, res) => {
        const { id } =
            req.params;

        if (
            !/^\d+$/.test(id)
        ) {
            return res.status(400).json({
                error:
                    "Invalid mod ID"
            });
        }

        const modPath =
            join(
                EXPORT_DIR,
                `${id}.mod`
            );

        try {
            await access(
                modPath,
                constants.F_OK
            );

            return res.download(
                modPath,
                `${id}.mod`
            );
        } catch {
            return res.status(404).json({
                error:
                    "Mod not found"
            });
        }
    }
);

// On-demand download of the Jeasan / RoflSecurity test mod.
app.get("/api/test-mod", async (req, res) => {
    try {
        await access(TEST_MOD_PATH, constants.F_OK);
    } catch {
        return res.status(404).json({
            error: "Test mod not found"
        });
    }

    return res.download(
        TEST_MOD_PATH,
        "testing-sounds.mod",
        error => {
            if (error) {
                console.error("TEST MOD DOWNLOAD ERROR:", error);

                if (!res.headersSent) {
                    res.status(error.code === "ENOENT" ? 404 : 500).end();
                }
            }
        }
    );
});

async function startServer() {
    const checkArchive = async archivePath => {
        let info;

        try {
            info = await lstat(archivePath);
        } catch (error) {
            if (error.code === "ENOENT") {
                throw new Error(`Base variant is missing: ${archivePath}. Run node build-base-variants.js first.`);
            }
            throw error;
        }

        if (!info.isFile() || info.isSymbolicLink() || info.size === 0) {
            throw new Error(`Base mod archive is invalid: ${archivePath}`);
        }

        return info;
    };

    const [emptyInfo, mutedInfo] = await Promise.all([
        checkArchive(BASE_EMPTY_ARCHIVE),
        checkArchive(BASE_MUTED_ARCHIVE)
    ]);

    app.listen(
        PORT,
        "127.0.0.1",
        () => {
            console.log(`Server listening on port ${PORT}`);
            console.log(`Empty base archive: ${BASE_EMPTY_ARCHIVE} (${emptyInfo.size} bytes)`);
            console.log(`Muted base archive: ${BASE_MUTED_ARCHIVE} (${mutedInfo.size} bytes)`);
        }
    );
}

startServer().catch(error => {
    console.error("SERVER STARTUP ERROR:", error.message);
    process.exitCode = 1;
});
