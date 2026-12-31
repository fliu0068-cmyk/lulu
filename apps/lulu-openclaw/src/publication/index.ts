// Layer-10 W11: unique publication, layered receipts and cross-end references.
export { PublicationBook, publicationChannelBindingRef } from "./book.ts";
export { ReferenceBook } from "./reference.ts";
export { openClawPublication, type OpenClawPublicationBindings, type OpenClawPublicationPorts } from "./openclaw.ts";
export { publicationRecheck, researchSourceResolver, type PublicationSourceOptions } from "./source.ts";
export {
  SyntheticHost, syntheticHostState,
  type SyntheticHostCall, type SyntheticHostFaultBehavior, type SyntheticHostFaultPoint,
  type SyntheticHostOptions, type SyntheticHostState, type SyntheticQueueItem,
} from "./host.ts";
export {
  PUBLICATION_RULE_VERSION, PUBLICATION_SCHEMA, PUBLICATION_SCHEMA_VERSION, PUBLICATION_TABLES,
  ensurePublicationSchema,
} from "./schema.ts";
export type * from "./types.ts";
