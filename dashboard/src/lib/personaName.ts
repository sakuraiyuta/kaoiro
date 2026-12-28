import type { DirectoryEntry, Envelope, Persona } from "./protocol";

function nonEmptyName(value: string | undefined): value is string {
  return typeof value === "string" && value.length > 0;
}

// Only what the record itself holds: an ID such as "constructor" would
// otherwise reach an inherited member.
// In a `$state` record a missing key read this way is not a dependency, so
// replace the record to add an entry instead of assigning to it.
export const own = <T>(
  record: Record<string, T> | undefined, id: string,
): T | undefined =>
  record !== undefined && Object.hasOwn(record, id) ? record[id] : undefined;

/** Resolve live identity first, then the restart-surviving directory. The
 *  directory fallback is needed for durable history that names an agent no
 *  longer present in the live map. A live agent always has a concrete persona,
 *  including the `default` persona, so the fallback does not replace live
 *  identity. The "directory-only IA" case in
 *  `responseTimeline.integration.test.ts` pins this fallback. Do not "fix" or
 *  remove it as part of issue #234 work in App.svelte, AgentCard, or
 *  AgentDetail. Unknown or unresolved ids stay visible as their raw id. */
export function personaForAgent(
  agentId: string,
  agents: Record<string, Envelope>,
  directory?: Record<string, DirectoryEntry>,
): Persona | DirectoryEntry["persona"] | undefined {
  return own(agents, agentId)?.persona ?? own(directory, agentId)?.persona;
}

export function agentDisplayName(
  agentId: string,
  agents: Record<string, Envelope>,
  directory?: Record<string, DirectoryEntry>,
): string {
  const entry = own(directory, agentId);
  const directoryName = entry?.display_name;
  if (nonEmptyName(directoryName)) return directoryName;

  const live = own(agents, agentId);
  if (nonEmptyName(live?.display_name)) return live.display_name;
  if (nonEmptyName(live?.persona?.name)) return live.persona.name;

  const directoryPersonaName = entry?.persona.name;
  if (nonEmptyName(directoryPersonaName)) return directoryPersonaName;

  return agentId;
}

export function projectDirectoryName(
  envelope: Envelope,
  directoryEntry: DirectoryEntry | undefined,
): Envelope {
  if (directoryEntry === undefined) return envelope;

  const directoryName = directoryEntry.display_name;
  const liveName = envelope.display_name;
  const displayName = nonEmptyName(directoryName)
    ? directoryName
    : nonEmptyName(liveName)
      ? liveName
      : undefined;

  if (displayName === undefined || displayName === envelope.display_name) return envelope;
  return { ...envelope, display_name: displayName };
}
