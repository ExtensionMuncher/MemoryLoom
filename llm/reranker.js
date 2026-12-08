/**
 * llm/reranker.js — optional second-stage relevance ranking for memory recall
 *
 * This is a real reranker service integration, independent from Memory Loom's
 * generation LLM connections and embedding provider. Supported API shapes:
 *   - compatible: vLLM / Infinity / Cohere-style /rerank
 *   - tei: Hugging Face TEI /rerank
 *   - ollama: Qwen3 rank-pooled models exposed through /api/show + /api/embed
 *
 * Reranking only receives the already-eligible shortlist. It never mutates
 * memories or embeddings. Any failure preserves the original retrieval order.
 */

import { getRequestHeaders } from "../../../../../script.js";
import { getSetting } from "../settings.js";
import { dlog } from "../lib/debug.js";

const PROVIDERS = new Set(["compatible", "tei", "ollama"]);
const TRANSPORTS = new Set(["direct", "server"]);

let sessionCredential = null;
let verifiedOllama = null;

function clampInt(value, fallback, min, max) {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(n)));
}

function stripHtml(text) {
    return String(text || "")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
}

function configSignature(config) {
    return JSON.stringify({
        provider: config.provider,
        transport: config.transport,
        url: config.url,
        model: config.model,
    });
}

/** Return normalized limits without requiring a valid endpoint/model. */
export function getRerankSettings() {
    const cfg = getSetting("vectorization.rerank", {}) || {};
    const legacyRaw = getSetting("vectorization.raw.rerank", false);
    return {
        enabled: cfg.enabled !== undefined ? !!cfg.enabled : !!legacyRaw,
        provider: String(cfg.provider || "compatible"),
        transport: String(cfg.transport || "direct"),
        url: String(cfg.url || "http://127.0.0.1:7997/rerank").trim(),
        model: String(cfg.model || "").trim(),
        maxCandidates: clampInt(cfg.maxCandidates, 24, 2, 40),
        charsPerCandidate: clampInt(cfg.charsPerCandidate, 1600, 400, 4000),
        timeoutMs: clampInt(cfg.timeoutMs, 20000, 3000, 60000),
    };
}

/** Validate and normalize the actual service configuration. */
export function getRerankConfig() {
    const cfg = getRerankSettings();
    if (!PROVIDERS.has(cfg.provider)) throw new Error("Select a supported reranker API format.");
    if (!TRANSPORTS.has(cfg.transport)) throw new Error("Select a supported reranker connection route.");

    let parsed;
    try {
        parsed = new URL(cfg.url);
    } catch {
        throw new Error("Enter the reranker server URL.");
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) {
        throw new Error("Use an HTTP(S) reranker endpoint without embedded credentials, query parameters, or fragments.");
    }

    if (cfg.provider !== "tei" && !cfg.model) {
        throw new Error("Enter the reranker model ID.");
    }

    if (cfg.provider === "ollama") {
        if (/(?:^|[-:])cloud(?:$|:)/i.test(cfg.model) || parsed.hostname === "ollama.com" || parsed.hostname.endsWith(".ollama.com")) {
            throw new Error("Use a locally installed Qwen3 rank model, not an Ollama cloud model.");
        }
        // Accept either a base URL or one of Ollama's API URLs. Internally we
        // always need the base because verification uses /api/show and ranking
        // uses /api/embed.
        parsed.pathname = parsed.pathname
            .replace(/\/(?:api\/(?:embed|embeddings|show)|v1\/rerank|rerank)\/?$/, "")
            .replace(/\/+$/, "") + "/";
    } else if (parsed.pathname === "/" || !parsed.pathname) {
        throw new Error("Enter the full rerank endpoint URL, not only the server base URL.");
    }

    return { ...cfg, url: parsed.href };
}

/** Session-only credential. Never written to ML settings/exports. */
export function setRerankSessionKey(value) {
    const key = String(value || "").trim();
    if (!key) {
        sessionCredential = null;
        return;
    }
    const config = getRerankConfig();
    sessionCredential = { signature: configSignature(config), key };
}

export function clearRerankSessionKey() {
    sessionCredential = null;
}

export function hasRerankSessionKey() {
    if (!sessionCredential) return false;
    try {
        return sessionCredential.signature === configSignature(getRerankConfig());
    } catch {
        return false;
    }
}

function candidateDocument(candidate, query, charLimit) {
    const entry = candidate?.entry || {};
    const delta = entry.delta || {};
    const prefix = [
        entry.title,
        entry.datetime,
        entry.primaryCharacter || (Array.isArray(entry.primaryCharacters) ? entry.primaryCharacters.join(", ") : ""),
        Array.isArray(entry.keyCharacters) ? entry.keyCharacters.join(", ") : "",
        Array.isArray(entry.tags) ? entry.tags.join(", ") : "",
        delta.delta,
        delta.after_state,
    ].map(stripHtml).filter(Boolean).join(" · ").slice(0, 360);

    const content = stripHtml(entry.content || "");
    const room = Math.max(1, charLimit - prefix.length - 1);
    let best = content.slice(0, room);

    // If the memory is longer than the service allowance, prefer a window with
    // query-term overlap instead of blindly preserving only the opening prose.
    if (content.length > room) {
        const terms = stripHtml(query).toLowerCase().split(/\s+/).filter(t => t.length >= 3);
        const stride = Math.max(1, Math.floor(room / 2));
        let bestScore = -1;
        for (let start = 0; start < content.length; start += stride) {
            const part = content.slice(start, start + room);
            const lower = part.toLowerCase();
            const score = terms.reduce((n, term) => n + (lower.includes(term) ? 1 : 0), 0);
            if (score > bestScore) {
                best = part;
                bestScore = score;
            }
            if (start + room >= content.length) break;
        }
    }

    return (prefix ? `${prefix}\n` : "") + best;
}

export function parseRerankScores(payload, count) {
    const rows = Array.isArray(payload) ? payload : payload?.results;
    if (!Array.isArray(rows) || rows.length !== count) {
        throw new Error("Reranker returned an incomplete result set.");
    }
    const seen = new Set();
    return rows.map(row => {
        const index = row?.index;
        const score = row?.relevance_score ?? row?.score;
        if (!Number.isInteger(index) || index < 0 || index >= count || seen.has(index) || typeof score !== "number" || !Number.isFinite(score)) {
            throw new Error("Reranker returned invalid candidate indices or scores.");
        }
        seen.add(index);
        return { index, score };
    }).sort((a, b) => b.score - a.score || a.index - b.index);
}

/** Parse Qwen3 rank-pooled two-class output returned through Ollama embeddings. */
export function parseOllamaRankScores(payload, count, yesIndex = 0) {
    const rows = payload?.embeddings;
    if (!Array.isArray(rows) || rows.length !== count) {
        throw new Error("Ollama returned an incomplete rank-score batch.");
    }
    return rows.map((pair, index) => {
        if (!Array.isArray(pair) || pair.length !== 2 || pair.some(x => typeof x !== "number" || !Number.isFinite(x) || x < 0) || pair[0] + pair[1] <= 0) {
            throw new Error("Ollama did not expose the Qwen3 two-class rank head. Use a rank-capable server if this runtime/model cannot expose it.");
        }
        return { index, score: pair[yesIndex] / (pair[0] + pair[1]) };
    }).sort((a, b) => b.score - a.score || a.index - b.index);
}

function cleanRankPromptText(value) {
    return String(value || "")
        .replace(/<\|[^<>]*\|>/g, " ")
        .replace(/<\/?think>/gi, " ");
}

function rankPrompt(query, document) {
    return '<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n' +
        '<|im_start|>user\n<Instruct>: Retrieve relevant roleplay memory evidence that answers the query.\n<Query>: ' + cleanRankPromptText(query) +
        '\n<Document>: ' + cleanRankPromptText(document) + '<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n';
}

async function withAbortTimeout(timeoutMs, fn) {
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    let timer = null;
    if (controller) timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fn(controller?.signal);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function postJson(config, url, body, fetcher = globalThis.fetch, signal = undefined) {
    const directHeaders = { "Content-Type": "application/json" };
    const headers = config.transport === "server"
        ? { ...(getRequestHeaders?.() || {}) }
        : directHeaders;
    if (!headers["Content-Type"] && !headers["content-type"]) headers["Content-Type"] = "application/json";

    if (sessionCredential?.signature === configSignature(config) && sessionCredential.key) {
        headers.Authorization = `Bearer ${sessionCredential.key}`;
    }

    const endpoint = config.transport === "server"
        ? `/proxy/${encodeURIComponent(url)}`
        : url;

    let response;
    try {
        response = await fetcher(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(body),
            signal,
            redirect: "error",
            credentials: config.transport === "server" ? "same-origin" : "omit",
            cache: "no-store",
        });
    } catch (error) {
        if (signal?.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
            throw new Error("Reranker timed out.");
        }
        throw new Error("Cannot reach the reranker. Check the endpoint, network, and CORS configuration.");
    }

    if (!response?.ok) {
        const status = Number(response?.status) || 0;
        const hint = config.transport === "server"
            ? " Verify the SillyTavern server proxy is enabled and can reach this endpoint."
            : (status === 0 ? "" : " Check the reranker URL/API format and CORS configuration.");
        throw new Error(`Reranker HTTP ${status || "error"}.${hint}`);
    }

    try {
        return await response.json();
    } catch {
        throw new Error("Reranker did not return JSON.");
    }
}

async function ollamaScores(config, query, documents, fetcher, signal, yesIndex) {
    const endpoint = new URL("api/embed", config.url).href;
    const payload = await postJson(config, endpoint, {
        model: config.model,
        input: documents.map(doc => rankPrompt(query, doc)),
        truncate: false,
        options: { num_ctx: 4096 },
        keep_alive: "5m",
    }, fetcher, signal);
    return parseOllamaRankScores(payload, documents.length, yesIndex);
}

const probeQuery = "Which fruit is red and commonly used in apple pie?";
const probeDocs = [
    "A train arrives at noon.",
    "Apples are red fruits commonly baked into pies.",
    "A notebook has blue covers.",
];

async function verifyOllama(config, fetcher, signal) {
    const info = await postJson(config, new URL("api/show", config.url).href, { model: config.model }, fetcher, signal);
    const meta = info?.model_info || {};
    const labels = meta["qwen3.classifier.output_labels"];
    const pooling = meta["qwen3.pooling_type"];
    if (meta["general.architecture"] !== "qwen3" || ![4, "4", "rank", "Rank"].includes(pooling) || !Array.isArray(labels) || labels.length !== 2 || !labels.includes("yes") || !labels.includes("no")) {
        throw new Error("Ollama model is not a verified Qwen3 rank-pooled GGUF with yes/no labels. Ordinary embedding/chat models are not valid rerankers in this mode.");
    }

    const yesIndex = labels.indexOf("yes");
    const scores = await ollamaScores(config, probeQuery, probeDocs, fetcher, signal, yesIndex);
    if (scores[0]?.index !== 1 || scores[0].score - (scores[1]?.score ?? 0) < 0.05) {
        throw new Error("Ollama rank-head calibration failed; original retrieval order will be used.");
    }
    verifiedOllama = { signature: configSignature(config), yesIndex };
    return scores;
}

export async function requestRerank(config, query, documents, fetcher = globalThis.fetch) {
    return withAbortTimeout(config.timeoutMs, async signal => {
        if (config.provider === "ollama") {
            if (verifiedOllama?.signature !== configSignature(config)) {
                await verifyOllama(config, fetcher, signal);
            }
            const scores = await ollamaScores(config, query, documents, fetcher, signal, verifiedOllama.yesIndex);
            if (scores.length > 1 && scores[0].score - scores.at(-1).score < 1e-7) {
                throw new Error("Ollama returned indistinguishable relevance scores.");
            }
            return scores;
        }

        const body = config.provider === "tei"
            ? { query, texts: documents, truncate: true }
            : { model: config.model, query, documents, top_n: documents.length, return_documents: false };
        const payload = await postJson(config, config.url, body, fetcher, signal);
        return parseRerankScores(payload, documents.length);
    });
}

/** Synthetic service test; no story/memory text is sent. */
export async function testRerankConnection(fetcher = globalThis.fetch) {
    const config = getRerankConfig();
    const ranked = config.provider === "ollama"
        ? await withAbortTimeout(config.timeoutMs, signal => verifyOllama(config, fetcher, signal))
        : await requestRerank(config, probeQuery, probeDocs, fetcher);
    return {
        ranked,
        expectedFirst: 1,
        passed: ranked?.[0]?.index === 1,
        provider: config.provider,
    };
}

/**
 * Reorder already-filtered candidates with an optional dedicated reranker.
 * Reranker scores are diagnostic only; service output order is authoritative.
 */
export async function rerankCandidates(candidates, _sidecarResult, queryText, injectionLimit = 3, debugInfo = null) {
    const settings = getRerankSettings();
    if (debugInfo) {
        Object.assign(debugInfo, {
            enabled: settings.enabled,
            attempted: false,
            applied: false,
            skipReason: "",
            poolSize: 0,
            provider: settings.provider,
        });
    }

    if (!settings.enabled) {
        if (debugInfo) debugInfo.skipReason = "Reranker is disabled.";
        return candidates;
    }
    if (!Array.isArray(candidates) || candidates.length <= 1) {
        if (debugInfo) debugInfo.skipReason = "One or fewer eligible candidates; reranking was unnecessary.";
        return candidates;
    }

    const limit = Math.max(1, Number(injectionLimit) || 3);
    if (candidates.length <= limit) {
        const reason = `${candidates.length} eligible candidate(s) fit within injection cap ${limit}.`;
        if (debugInfo) debugInfo.skipReason = reason;
        return candidates;
    }

    let config;
    try {
        config = getRerankConfig();
    } catch (error) {
        const reason = error?.message || String(error);
        console.warn(`[ML] Reranker skipped — ${reason}`);
        if (debugInfo) debugInfo.skipReason = reason;
        return candidates;
    }

    const query = stripHtml(queryText).slice(0, 1600);
    if (!query) {
        if (debugInfo) debugInfo.skipReason = "Retrieval query was empty.";
        return candidates;
    }

    const poolSize = Math.min(candidates.length, config.maxCandidates);
    const pool = candidates.slice(0, poolSize);
    const tail = candidates.slice(poolSize);
    const documents = pool.map(candidate => candidateDocument(candidate, query, config.charsPerCandidate));

    if (debugInfo) {
        debugInfo.attempted = true;
        debugInfo.poolSize = poolSize;
        debugInfo.provider = config.provider;
    }

    try {
        dlog(`Reranker: ranking ${pool.length} candidate(s) via ${config.provider} service`);
        const rankedScores = await requestRerank(config, query, documents);
        const ranked = rankedScores.map(({ index, score }, rank) => ({
            ...pool[index],
            rerankScore: score,
            rerankRank: rank + 1,
        }));

        if (debugInfo) {
            debugInfo.applied = true;
            debugInfo.skipReason = "";
            debugInfo.returnedCount = ranked.length;
        }
        return [...ranked, ...tail];
    } catch (error) {
        const reason = error?.message || String(error);
        console.warn("[ML] Reranker failed; keeping original retrieval order:", error);
        if (debugInfo) debugInfo.skipReason = `Reranker unavailable: ${reason}`;
        return candidates;
    }
}
