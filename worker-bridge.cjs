const fs = require("fs");
const path = require("path");
const vm = require("vm");
const { parentPort } = require("worker_threads");
const { performance } = require("perf_hooks");

function resolvePublicDir() {
    const candidates = [];
    const seen = new Set();
    const addCandidate = (dir) => {
        const normalized = path.resolve(dir);
        if (!seen.has(normalized)) {
            seen.add(normalized);
            candidates.push(normalized);
        }
    };

    if (process.env.MINER_PUBLIC_DIR) {
        addCandidate(process.env.MINER_PUBLIC_DIR);
    }

    // Prefer local self-contained folder first.
    addCandidate(path.resolve(__dirname, "public"));
    // Usual layout in monorepo: terminal-miner/* with ../public/*
    addCandidate(path.resolve(__dirname, "..", "public"));
    // Fallback to runtime cwd/public
    addCandidate(path.resolve(process.cwd(), "public"));

    for (const dir of candidates) {
        if (fs.existsSync(path.join(dir, "worker.js"))) {
            return dir;
        }
    }

    throw new Error(
        `Could not find public directory with worker.js. Checked: ${candidates.join(", ")}`
    );
}

const PUBLIC_DIR = resolvePublicDir();
const MINER_WORKER_PATH = path.join(PUBLIC_DIR, "worker.js");

function resolveImportPath(scriptPath) {
    if (/^https?:\/\//i.test(scriptPath)) {
        throw new Error(`importScripts URL is not supported in CLI mode: ${scriptPath}`);
    }

    if (scriptPath.startsWith("/")) {
        return path.resolve(PUBLIC_DIR, scriptPath.replace(/^\/+/, ""));
    }

    if (path.isAbsolute(scriptPath)) {
        return scriptPath;
    }

    return path.resolve(path.dirname(MINER_WORKER_PATH), scriptPath);
}

function importScriptsShim(...scripts) {
    for (const script of scripts) {
        const absolute = resolveImportPath(script);
        const source = fs.readFileSync(absolute, "utf8");
        vm.runInThisContext(source, { filename: absolute });
    }
}

globalThis.self = globalThis;
globalThis.location = {
    href: `file://${MINER_WORKER_PATH.replace(/\\/g, "/")}`
};
globalThis.performance = globalThis.performance || performance;
globalThis.importScripts = importScriptsShim;
globalThis.atob = globalThis.atob || ((value) => Buffer.from(value, "base64").toString("binary"));
globalThis.btoa = globalThis.btoa || ((value) => Buffer.from(value, "binary").toString("base64"));
globalThis.postMessage = (message) => {
    // The published worker uses browser-facing message names. Convert those to
    // the existing CLI worker protocol before forwarding them to core.cjs.
    if (message?.type === "submitWork") {
        parentPort.postMessage({ type: "submit", data: message.data });
        return;
    }

    if (message?.type === "hashrate") {
        // core.cjs expects kH/s and converts it to H/s for display. The
        // published worker already reports H/s, so convert it here.
        parentPort.postMessage({
            type: "hashrate",
            value: (Number(message.data?.windowHashrate) || 0) / 1000
        });
        return;
    }

    if (message?.type === "error") {
        parentPort.postMessage({ type: "log", message: message.message || "Worker error" });
        return;
    }

    parentPort.postMessage(message);
};
globalThis.onmessage = null;
const messageListeners = [];
globalThis.addEventListener = (type, listener) => {
    if (type === "message" && typeof listener === "function") {
        messageListeners.push(listener);
    }
};

// Force the bundled worker to run its browser-worker code path instead of Node path.
globalThis.process = undefined;

parentPort.on("message", (data) => {
    // Adapt the CLI's { algo, work } envelope to the published worker's
    // browser protocol. The downloaded worker is built for YesPowerSUGAR;
    // its hashing entry point does not receive an algorithm argument.
    const event = data?.work
        ? { data: { type: "newWork", data: data.work } }
        : { data };

    if (typeof globalThis.onmessage === "function") {
        globalThis.onmessage(event);
    }
    for (const listener of messageListeners) {
        listener(event);
    }
});

const workerSource = fs.readFileSync(MINER_WORKER_PATH, "utf8");
vm.runInThisContext(workerSource, { filename: MINER_WORKER_PATH });
