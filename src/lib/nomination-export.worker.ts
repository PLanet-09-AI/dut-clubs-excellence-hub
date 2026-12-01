/// <reference lib="webworker" />
/**
 * Runs the nomination ZIP export off the main thread. Dedicated workers are not
 * subject to Chrome's background-tab timer throttling, so downloads, retries and
 * time-outs keep their pace while the admin works in another tab.
 *
 * The worker does all fetching and ZIP building, and transfers the ZIP back to
 * the page as a ReadableStream. The PAGE writes it into the chosen file, so it
 * knows exactly when the file has been fully written and closed (only then is it
 * safe to open).
 *
 * In:  { nominations, zipName }
 * Out: { type: "ready" } → { type: "stream", stream } → progress… → { type: "done", result } | { type: "error", message }
 */
import { createNominationsZipStream, type ExportNomination } from "./nomination-export";

type StartMessage = { nominations: ExportNomination[]; zipName: string };

const ctx = self as unknown as DedicatedWorkerGlobalScope;

// Handshake: the page only starts the export once the worker has loaded.
ctx.postMessage({ type: "ready" });

ctx.onmessage = async (event: MessageEvent<StartMessage>) => {
  const { nominations, zipName } = event.data;
  try {
    const { stream, result } = createNominationsZipStream(nominations, zipName, {
      onProgress: (progress) => ctx.postMessage({ type: "progress", progress }),
    });
    ctx.postMessage({ type: "stream", stream }, [stream as unknown as Transferable]);
    ctx.postMessage({ type: "done", result: await result });
  } catch (err) {
    ctx.postMessage({ type: "error", message: err instanceof Error ? err.message : String(err) });
  }
};
