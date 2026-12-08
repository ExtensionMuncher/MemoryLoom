/**
 * data/scenes.js — Scene open/close and summary management
 *
 * Scenes track contiguous message ranges in the chat. The user opens a scene
 * by clicking the fa-book-open button on a message, and closes it by clicking
 * the fa-feather button (which triggers the memory writer flow).
 *
 * Scene records are stored as an array in chat_metadata.ml.scenes.
 *
 * Key rules:
 *   - Only one scene can be open at a time
 *   - Scene summaries are INTERNAL ONLY — never injected into the main ST prompt
 *   - Closed scenes cannot be reopened (they are historical records)
 */


import { getScenes, saveScenes, getOpenSceneId, saveOpenSceneId, getConsolidations as getConsolidationsForScenes, getPendingEntries, savePendingEntries, getChatData, persistChatData, captureChatPersistenceTarget, runDurableChatTransaction } from "./storage.js";
import { getAllEntries, deleteEntry } from "./entries.js";
import { captureVectorDeletionContext, deleteEntryVector } from "../embed/embedder.js";
import { getSetting, setSetting } from "../settings.js";

// ─── ID Generation ────────────────────────────────────────

/**
 * Generate a scene ID based on the starting message index.
 * Format: ml_scene_{messageStart}
 *
 * @param {number} messageStart
 * @returns {string}
 */
export function generateSceneId(messageStart) {
    return `ml_scene_${messageStart}`;
}

/** Fresh identity for the exact source represented by a scene record. */
export function generateSceneSourceRevision() {
    return `mlsr_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

// ─── Scene CRUD ───────────────────────────────────────────

/**
 * Open a new scene starting at the given message index.
 * Closes any currently open scene first.
 *
 * @param {number} messageStart - The ST message ID where the scene begins
 * @returns {object} The created scene object
 */
export function createScene(messageStart) {
    // Close any currently open scene first (a scene without an end is invalid)
    const currentOpenId = getOpenSceneId();
    if (currentOpenId) {
        console.warn(`[ML] Auto-closing open scene ${currentOpenId} before opening new scene`);
        // Mark the old scene as closed without a proper end — user will need to fix manually
        closeSceneSilent(currentOpenId);
    }

    const scenes = getScenes();

    // Prevent creating a scene on a message that's already part of a closed scene
    const alreadyInClosed = scenes.some(s =>
        s.status === "closed" &&
        messageStart >= s.messageStart &&
        (s.messageEnd === null || messageStart <= s.messageEnd)
    );
    if (alreadyInClosed) {
        console.warn(`[ML] Message ${messageStart} is already part of a closed scene`);
        return null;
    }

    const scene = {
        id: generateSceneId(messageStart),
        status: "open",
        messageStart: messageStart,
        messageEnd: null,
        llmSummary: "",
        generation: {
            status: "idle",
            summary: "pending",
            memories: "pending",
            world: "pending",
            error: "",
            updatedAt: Date.now(),
        },
        consolidatedInto: null,
        sourceRevision: generateSceneSourceRevision(),
        createdAt: Date.now(),
    };

    scenes.push(scene);
    saveScenes(scenes);
    saveOpenSceneId(scene.id);

    console.log(`[ML] Scene opened: ${scene.id} at message ${messageStart}`);
    return scene;
}

/**
 * Close a scene at the given message index.
 * Sets the scene's end message and triggers the memory writer flow.
 *
 * @param {string} sceneId
 * @param {number} messageEnd - The ST message ID where the scene ends
 * @returns {object|null} The closed scene, or null if not found
 */
export function closeScene(sceneId, messageEnd) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) {
        console.warn(`[ML] Scene not found: ${sceneId}`);
        return null;
    }

    if (scene.status !== "open") {
        console.warn(`[ML] Scene ${sceneId} is not open (status: ${scene.status})`);
        return null;
    }

    // Prevent closing on a message before the scene started
    if (messageEnd < scene.messageStart) {
        console.warn(`[ML] Scene end message ${messageEnd} is before start ${scene.messageStart}`);
        return null;
    }

    scene.status = "closed";
    scene.messageEnd = messageEnd;
    scene.sourceRevision = generateSceneSourceRevision();
    saveScenes(scenes);
    saveOpenSceneId(null);

    console.log(`[ML] Scene closed: ${sceneId} (messages ${scene.messageStart}–${messageEnd})`);
    return scene;
}

/**
 * Silently close a scene without an end message.
 * Used when a new scene is opened while another is still open.
 *
 * @param {string} sceneId
 * @returns {object|null}
 */
function closeSceneSilent(sceneId) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;

    scene.status = "closed";
    scene.messageEnd = scene.messageStart; // Mark same start/end to indicate orphaned
    scene.sourceRevision = generateSceneSourceRevision();
    saveScenes(scenes);
    saveOpenSceneId(null);
    return scene;
}

/**
 * Get the currently open scene.
 * @returns {object|null}
 */
export function getOpenScene() {
    const openId = getOpenSceneId();
    if (!openId) return null;

    const scenes = getScenes();
    const scene = scenes.find(s => s.id === openId && s.status === "open");
    if (!scene && openId) {
        // Open scene ID points to a scene that's no longer open — clean up
        saveOpenSceneId(null);
    }
    return scene || null;
}

/**
 * Get a scene by ID.
 * @param {string} id
 * @returns {object|undefined}
 */
export function getScene(id) {
    const scenes = getScenes();
    return scenes.find(s => s.id === id);
}

/** Ensure legacy/imported scenes have an explicit source-revision identity. */
export function ensureSceneSourceRevision(sceneId) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;
    if (!scene.sourceRevision) {
        scene.sourceRevision = generateSceneSourceRevision();
        saveScenes(scenes);
    }
    return scene;
}

/**
 * Get all scenes, sorted by messageStart ascending.
 * @returns {object[]}
 */
export function getAllScenes() {
    const scenes = getScenes();
    return [...scenes].sort((a, b) => a.messageStart - b.messageStart);
}

/**
 * Delete a scene record.
 * @param {string} id
 * @returns {boolean} True if deleted
 */
export function deleteScene(id) {
    const scenes = getScenes();
    const index = scenes.findIndex(s => s.id === id);
    if (index === -1) return false;

    // If this was the open scene, clear the open scene ID
    if (getOpenSceneId() === id) {
        saveOpenSceneId(null);
    }

    scenes.splice(index, 1);
    saveScenes(scenes);
    console.log(`[ML] Scene deleted: ${id}`);
    return true;
}

// ─── Scene Summary Management ─────────────────────────────

/**
 * Update a scene's internal LLM summary.
 * These summaries are INTERNAL ONLY — never injected into the main ST prompt.
 * They are used by the memory writer for context when generating entries.
 *
 * @param {string} sceneId
 * @param {string} summary - The LLM-generated scene summary
 * @returns {object|null}
 */
export function updateSceneSummary(sceneId, summary) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;

    scene.llmSummary = summary;
    saveScenes(scenes);
    console.log(`[ML] Scene summary updated: ${sceneId}`);
    return scene;
}

/**
 * Get all previous closed scene summaries for context.
 * Used by the memory writer to maintain continuity between scenes.
 *
 * @param {string} [excludeSceneId] - Optional scene ID to exclude (the current one being summarized)
 * @returns {string[]} Array of summary strings
 */
export function getPreviousSceneSummaries(excludeSceneId = null) {
    const scenes = getScenes();
    const current = excludeSceneId ? scenes.find(s => s.id === excludeSceneId) : null;
    return scenes
        .filter(s => s.status === "closed" && s.llmSummary && s.id !== excludeSceneId &&
            (!current || s.messageStart < current.messageStart))
        .sort((a, b) => a.messageStart - b.messageStart)
        .map(s => s.llmSummary);
}

// ─── Message Range Checks ─────────────────────────────────

/**
 * Check if a message is within a scene's range.
 * @param {object} scene
 * @param {number} mesId
 * @returns {boolean}
 */
export function isMessageInScene(scene, mesId) {
    if (!scene) return false;
    if (mesId < scene.messageStart) return false;
    if (scene.messageEnd !== null && mesId > scene.messageEnd) return false;
    return true;
}

/**
 * Check if a message is in any closed scene.
 * @param {number} mesId
 * @returns {boolean}
 */
export function isMessageInClosedScene(mesId) {
    const scenes = getScenes();
    return scenes.some(s => s.status === "closed" && isMessageInScene(s, mesId));
}

/**
 * Check if a message is in the currently open scene.
 * @param {number} mesId
 * @returns {boolean}
 */
export function isMessageInOpenScene(mesId) {
    const openScene = getOpenScene();
    return openScene ? isMessageInScene(openScene, mesId) : false;
}

/**
 * Get the scene that contains a given message, if any.
 * @param {number} mesId
 * @returns {object|undefined}
 */
export function getSceneForMessage(mesId) {
    const scenes = getScenes();
    return scenes.find(s => isMessageInScene(s, mesId));
}

// ─── Consolidation Helpers ────────────────────────────────

/**
 * Get scenes that are eligible for consolidation.
 * These are closed scenes that haven't already been consolidated.
 *
 * @returns {object[]}
 */
export function getScenesForConsolidation() {
    const scenes = getScenes();
    return scenes.filter(s =>
        s.status === "closed" &&
        s.llmSummary &&
        !s.consolidatedInto
    );
}

/**
 * Mark a scene as having been consolidated into a consolidation entry.
 * @param {string} sceneId
 * @param {string} consolidationId
 * @returns {object|null}
 */
export function markSceneConsolidated(sceneId, consolidationId) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;

    scene.consolidatedInto = consolidationId;
    saveScenes(scenes);
    return scene;
}

/**
 * Persist scene-close writer progress so a failed stage can be retried without
 * rerunning successful stages or duplicating pending memories.
 */
export function updateSceneGeneration(sceneId, patch = {}) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;

    scene.generation = {
        status: "idle",
        summary: scene.llmSummary ? "complete" : "pending",
        memories: "pending",
        world: "pending",
        error: "",
        ...(scene.generation || {}),
        ...patch,
        updatedAt: Date.now(),
    };
    saveScenes(scenes);
    return scene;
}

/** Restore a scene from the consolidated archive. */
export function unmarkSceneConsolidated(sceneId) {
    const scenes = getScenes();
    const scene = scenes.find(s => s.id === sceneId);
    if (!scene) return null;
    scene.consolidatedInto = null;
    saveScenes(scenes);
    return scene;
}

// ─── Initialization ───────────────────────────────────────

/**
 * Initialize the scene counter.
 * Called on chat change to ensure the open scene ID is valid.
 * If the open scene is no longer in the scenes array, clear the reference.
 */
export function initSceneCounter() {
    const openId = getOpenSceneId();
    if (!openId) return;

    const scenes = getScenes();
    const stillExists = scenes.some(s => s.id === openId && s.status === "open");
    if (!stillExists) {
        console.warn(`[ML] Open scene ${openId} no longer exists — clearing reference`);
        saveOpenSceneId(null);
    }
}

// ─── Undo Last Scan ───────────────────────────────────────

function targetIdentity(target) {
    return {
        kind: target.kind,
        chatId: target.chatId,
        groupId: target.groupId || null,
        characterId: target.characterId ?? null,
    };
}

function sameTargetIdentity(receipt, target) {
    return Boolean(receipt && target
        && receipt.chatId === target.chatId
        && receipt.kind === target.kind
        && (receipt.groupId || null) === (target.groupId || null)
        && (receipt.characterId ?? null) === (target.characterId ?? null));
}

function sceneMatchesUndoReceipt(scene, receipt) {
    if (!scene || !receipt) return false;
    return scene.id === receipt.sceneId
        && Number(scene.messageStart) === Number(receipt.messageStart)
        && Number(scene.messageEnd) === Number(receipt.messageEnd)
        && String(scene.sourceRevision || "") === String(receipt.sourceRevision || "")
        && Number(scene.createdAt || 0) === Number(receipt.createdAt || 0);
}

/**
 * Record a chat-scoped receipt for the exact closed scene. Unlike the legacy
 * global scene ID, this survives reload without being capable of resolving
 * against a different chat that happens to have the same start index.
 */
export function recordLastClosedScene(sceneId) {
    const scene = getScene(sceneId);
    if (!scene) return false;
    const target = captureChatPersistenceTarget();
    const data = getChatData();
    data.lastScanUndoReceipt = {
        ...targetIdentity(target),
        sceneId: scene.id,
        messageStart: scene.messageStart,
        messageEnd: scene.messageEnd,
        sourceRevision: scene.sourceRevision || "",
        createdAt: scene.createdAt || 0,
        recordedAt: Date.now(),
    };
    // Old <=0.1.48 global markers are deliberately made non-authoritative.
    setSetting("scan.lastClosedSceneId", null);
    persistChatData();
    return true;
}

/** Batch scans are not represented by a single reversible scene receipt. */
export function markBatchScanPerformed() {
    const data = getChatData();
    data.lastScanUndoReceipt = null;
    setSetting("scan.lastClosedSceneId", null);
    persistChatData();
}

/** Check whether the CURRENT chat still owns the exact scene recorded by undo. */
export function getUndoStatus() {
    // Never honor a <=0.1.48 unscoped global marker.
    if (getSetting("scan.lastClosedSceneId", null)) setSetting("scan.lastClosedSceneId", null);
    const receipt = getChatData().lastScanUndoReceipt || null;
    if (!receipt) return { available: false, reason: "No scan to undo", sceneId: null };

    let target;
    try { target = captureChatPersistenceTarget(); } catch {
        return { available: false, reason: "No active chat", sceneId: null };
    }
    if (!sameTargetIdentity(receipt, target)) {
        return { available: false, reason: "The last scan belongs to a different chat", sceneId: null };
    }
    const scene = getScene(receipt.sceneId);
    if (!sceneMatchesUndoReceipt(scene, receipt)) {
        return { available: false, reason: "The scanned scene has changed since the undo receipt was created", sceneId: null };
    }
    return { available: true, reason: "", sceneId: receipt.sceneId, receipt };
}

/**
 * Undo the last scan only when the current chat still contains the exact scene
 * captured by the receipt, and acknowledge success only after disk readback.
 */
export async function undoLastScan() {
    const status = getUndoStatus();
    if (!status.available) return false;
    const sceneId = status.sceneId;
    const receipt = status.receipt;
    const removedEntries = [];
    const vectorContext = captureVectorDeletionContext();

    const result = await runDurableChatTransaction(() => {
        const currentStatus = getUndoStatus();
        if (!currentStatus.available || !sceneMatchesUndoReceipt(getScene(sceneId), receipt)) {
            throw new Error("Undo receipt became stale before the scan could be removed.");
        }
        for (const entry of getAllEntries()) {
            if (entry.sceneId !== sceneId) continue;
            removedEntries.push(structuredClone(entry));
            if (!deleteEntry(entry.id)) throw new Error(`Could not remove generated memory ${entry.id}.`);
        }
        const pending = getPendingEntries() || [];
        const keep = pending.filter(p => p.sceneId !== sceneId);
        if (keep.length !== pending.length) savePendingEntries(keep.length ? keep : null);
        const deleted = deleteScene(sceneId);
        getChatData().lastScanUndoReceipt = null;
        return { deleted, removed: removedEntries.length };
    }, persisted => {
        if (!persisted) return false;
        const sceneGone = !(persisted.scenes || []).some(scene => scene?.id === sceneId && String(scene?.sourceRevision || "") === String(receipt.sourceRevision || ""));
        const entriesGone = !Object.values(persisted.entries || {}).some(entry => entry?.sceneId === sceneId);
        const pending = persisted.pendingEntries ? (Array.isArray(persisted.pendingEntries) ? persisted.pendingEntries : Object.values(persisted.pendingEntries)) : [];
        const pendingGone = !pending.some(entry => entry?.sceneId === sceneId);
        return sceneGone && entriesGone && pendingGone && !persisted.lastScanUndoReceipt;
    });

    for (const entry of removedEntries) {
        await deleteEntryVector(entry, vectorContext).catch(err => console.warn("[ML] Undo: vector delete failed:", err));
    }
    console.log(`[ML] Undid last scan: scene ${sceneId}, removed ${result.removed} committed + cleared pending`);
    return result.deleted || result.removed > 0;
}

