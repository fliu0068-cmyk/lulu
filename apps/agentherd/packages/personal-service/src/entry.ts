// The library is inert on import. Only the separate CLI calls the host entry.

export { type HostChannel, type HostChannelState, hostCommand, managedHost } from "./host.ts";
export { checkDatabase, hostFiles, privateDirectory, readPrivate } from "./host-files.ts";
export { modelAttempts, tokenPlanName, validTokenPlanKey } from "./host-model.ts";
export {
  appointmentInterpreter,
  checkProfileRequest,
  type ManagedAdapters,
  managedCapabilities,
  preparedSelection,
  profileBinding,
} from "./managed-capabilities.ts";
export * from "./run.ts";
