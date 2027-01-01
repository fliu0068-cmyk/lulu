// Synthetic child used only to exit between durable ledger boundaries.
// Usage: node layer-child.mjs <mode> <file> <scope> <binding> <namespace> <message-id> <fingerprint>
import { LayerStore } from "../../index.ts";

const [mode, file, scopeRef, bindingEpoch, namespace, messageId, fingerprint] = process.argv.slice(2);
if (!mode || !file || !scopeRef || !bindingEpoch || !namespace || !messageId || !fingerprint) {
  console.error("missing child arguments");
  process.exit(2);
}
const store = LayerStore.open({ file, scopeRef, bindingEpoch });
const result = store.registerInbound({
  sourceNamespace: namespace, sourceMessageId: messageId, contentFingerprint: fingerprint,
  receivedAt: Date.now(),
});
if (result.outcome !== "applied") {
  console.error("admission was not applied:", result.outcome, result.reason);
  process.exit(3);
}
if (mode === "after-commit") {
  console.log(JSON.stringify({ id: result.event.id, inputSeq: result.event.inputSeq, status: result.event.status }));
  process.exit(0);
}
if (mode === "crash-in-observation") {
  store.commitObservation({
    incidentId: "crash-incident", inboundIds: [result.event.id],
    apply: () => { process.exit(7); },
  });
  process.exit(4);
}
process.exit(5);
