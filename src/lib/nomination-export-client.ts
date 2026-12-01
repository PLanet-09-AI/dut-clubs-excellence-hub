/**
 * Main-thread side of the nomination ZIP export.
 *
 * 1. Opens the "Save as" dialog (must happen synchronously in the click handler).
 * 2. Holds a Web Lock for the whole export — Chrome does not freeze background
 *    tabs that hold one, so the download continues when the admin switches tabs.
 * 3. Runs the downloads + ZIP building in a Web Worker (no background timer
 *    throttling). The worker streams the ZIP bytes back and this page writes them
 *    into the chosen file, so "saved" is only reported once the file is closed.
 *    Falls back to the main thread if the worker can't run.
 */
import { getBlob, ref as storageRef } from "firebase/storage";
import { storage } from "@/lib/firebase";
import {
  writeNominationsZip,
  zipFileName,
  type ExportNomination,
  type ExportProgress,
  type ExportResult,
} from "@/lib/nomination-export";

export type { ExportNomination, ExportProgress, ExportResult } from "@/lib/nomination-export";

type SaveFileHandle = {
  createWritable: () => Promise<WritableStream<Uint8Array>>;
  /** Chrome/Edge: deletes the file. Not available everywhere. */
  remove?: () => Promise<void>;
};

type SaveFilePicker = (options: {
  suggestedName?: string;
  types?: { description: string; accept: Record<string, string[]> }[];
}) => Promise<SaveFileHandle>;

type SaveTarget = { handle: SaveFileHandle; writable: WritableStream<Uint8Array> };

/**
 * Must be called synchronously from the click handler (before any await) so the
 * browser still treats the "Save as" dialog as user-initiated.
 *
 * Note: Chrome creates the chosen .zip as an EMPTY file straight away and only
 * fills it when the stream closes — opening it before then shows "invalid ZIP".
 */
function openSaveTarget(fileName: string): Promise<SaveTarget | null> | null {
  const picker = (window as unknown as { showSaveFilePicker?: SaveFilePicker }).showSaveFilePicker;
  if (typeof picker !== "function") return null;
  return picker({
    suggestedName: fileName,
    types: [{ description: "ZIP archive", accept: { "application/zip": [".zip"] } }],
  }).then(
    async (handle) => ({ handle, writable: await handle.createWritable() }),
    (err: unknown) => {
      if (err instanceof DOMException && err.name === "AbortError") throw err;
      return null; // picker unavailable (e.g. iframe) → fall back to blob download
    },
  );
}

/** Remove the empty placeholder file left behind when an export fails. */
async function discardSaveTarget(target: SaveTarget) {
  try {
    await target.writable.abort();
  } catch {
    /* already errored/closed/transferred */
  }
  try {
    await target.handle.remove?.();
  } catch {
    /* not supported — leave it */
  }
}

function triggerDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoke later — revoking immediately can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/** Hold a Web Lock while `fn` runs: Chrome won't freeze a tab that holds one. */
async function withExportLock<T>(fn: () => Promise<T>): Promise<T> {
  const locks = (navigator as Navigator & { locks?: LockManager }).locks;
  if (!locks?.request) return fn();
  return locks.request("salea-nomination-zip-export", { mode: "exclusive" }, fn) as Promise<T>;
}

/** Firestore Timestamps lose their toDate() when copied to a worker — send ISO strings. */
function toTransferable(n: ExportNomination): ExportNomination {
  const ts = n.createdAt;
  const createdAt =
    ts && typeof ts === "object" && typeof ts.toDate === "function" ? ts.toDate().toISOString() : ts;
  return JSON.parse(JSON.stringify({ ...n, createdAt })) as ExportNomination;
}

/** Firebase SDK fallback (main-thread mode only — the worker has no SDK). */
const sdkFallback = (file: { path: string }) => getBlob(storageRef(storage, file.path));

type WorkerMessage =
  | { type: "ready" }
  | { type: "stream"; stream: ReadableStream<Uint8Array> }
  | { type: "progress"; progress: ExportProgress }
  | { type: "done"; result: ExportResult }
  | { type: "error"; message: string };

/** Start the worker and wait for its "ready" handshake (null if it can't load). */
async function startExportWorker(): Promise<Worker | null> {
  if (typeof Worker === "undefined") return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL("./nomination-export.worker.ts", import.meta.url), {
      type: "module",
      name: "salea-zip-export",
    });
  } catch {
    return null;
  }
  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 15_000);
    worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
      if (e.data?.type === "ready") {
        clearTimeout(timer);
        resolve(true);
      }
    };
    worker.onerror = (e) => {
      e.preventDefault();
      clearTimeout(timer);
      resolve(false);
    };
  });
  if (!ready) {
    worker.terminate();
    return null;
  }
  return worker;
}

/**
 * The worker fetches and builds the ZIP and streams the bytes back; this page
 * writes them into the file. Resolves only when the file is fully written AND
 * closed (or the Blob is complete) and the worker has reported its summary.
 */
function runInWorker(
  worker: Worker,
  nominations: ExportNomination[],
  zipName: string,
  writable: WritableStream<Uint8Array> | null,
  onProgress?: (p: ExportProgress) => void,
): Promise<{ result: ExportResult; blob?: Blob }> {
  return new Promise((resolve, reject) => {
    let written: Promise<Blob | undefined> | null = null;
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    worker.onmessage = (e: MessageEvent<WorkerMessage>) => {
      const msg = e.data;
      if (msg.type === "progress") onProgress?.(msg.progress);
      else if (msg.type === "stream") {
        written = writable
          ? msg.stream.pipeTo(writable, { preventAbort: true }).then(() => undefined)
          : new Response(msg.stream).blob();
        written.catch(fail);
      } else if (msg.type === "done") {
        if (!written) return fail(new Error("Export worker sent no data"));
        written.then((blob) => {
          if (settled) return;
          settled = true;
          resolve({ result: msg.result, blob });
        }, fail);
      } else if (msg.type === "error") fail(new Error(msg.message));
    };
    worker.onerror = (e) => {
      e.preventDefault();
      fail(new Error(e.message || "The export worker crashed"));
    };
    worker.postMessage({ nominations, zipName });
  });
}

/** Can this browser move a ReadableStream between threads? (Chrome/Edge 87+, Firefox 103+.) */
function canTransferStreams(): boolean {
  try {
    const { port1 } = new MessageChannel();
    const rs = new ReadableStream();
    port1.postMessage(rs, [rs as unknown as Transferable]);
    port1.close();
    return true;
  } catch {
    return false;
  }
}

export async function exportNominationsZip(
  nominations: ExportNomination[],
  options: {
    zipLabel?: string;
    /** Award year shown in the ZIP name, e.g. "SALEA 2026 - All Nominations …". */
    year?: number;
    onProgress?: (p: ExportProgress) => void;
  } = {},
): Promise<ExportResult> {
  if (nominations.length === 0) throw new Error("No nominations to export.");
  const zipName = zipFileName(nominations, options.zipLabel, options.year);

  // Ask where to save first — this must happen before any await.
  const targetPromise = openSaveTarget(zipName);
  let target: SaveTarget | null = null;
  if (targetPromise) {
    try {
      target = await targetPromise;
    } catch {
      return { zipName, nominationCount: 0, fileCount: 0, linkCount: 0, failed: [], cancelled: true };
    }
  }

  const rows = nominations.map(toTransferable);
  try {
    return await withExportLock(async () => {
      const worker = canTransferStreams() ? await startExportWorker() : null;
      let out: { result: ExportResult; blob?: Blob };
      if (worker) {
        try {
          out = await runInWorker(worker, rows, zipName, target?.writable ?? null, options.onProgress);
        } finally {
          worker.terminate();
        }
      } else {
        out = await writeNominationsZip(rows, zipName, target?.writable ?? null, {
          onProgress: options.onProgress,
          fallback: sdkFallback,
        });
      }
      if (out.blob) triggerDownload(out.blob, zipName);
      return out.result;
    });
  } catch (err) {
    if (target) await discardSaveTarget(target);
    throw err;
  }
}
