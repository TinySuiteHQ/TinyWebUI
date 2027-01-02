export const EXPAND_CONTEXT = 'expand_context';
const hint = (ref: string) => `[Full output retained. Read it with ${EXPAND_CONTEXT}("${ref}", grep=... or offset/limit).]`;

export function artifactHint(id: string): string {
  return hint(id.slice(0, 10));
}

// Forks and imports allocate new IDs. Only rewrite the generated marker and
// its final instruction, never identifiers quoted inside the retained text.
export function rebindArtifact(stub: string | null, id: string | null): string | null {
  if (!stub || !id) return stub;
  const old = /^\[compacted: artifact ([\w.-]+) · /.exec(stub)?.[1];
  if (!old) return stub;
  const marker = stub.replace(old, id);
  for (const previous of [artifactHint(old), hint(old)]) {
    const start = marker.lastIndexOf(previous);
    if (start >= 0) return marker.slice(0, start) + artifactHint(id) + marker.slice(start + previous.length);
  }
  return marker;
}
