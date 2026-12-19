/**
 * The note a tool result carries for a file the model made (create_file,
 * generate_image). The model reads it as the outcome of its call; the page
 * finds it in the result and draws the file as a card under the answer. One
 * module for both directions, like attachment_note.ts, so they cannot drift.
 */

export interface OutputRef { id: string, filename: string, mime: string, size: number }

/** Bytes as people read them: 812 B, 14.2 KB, 3.1 MB. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function outputNote(out: OutputRef): string {
  return `[Output file: "${out.filename}" (id: ${out.id}, ${out.mime}, ${out.size} bytes)]`;
}

const NOTE = /\[Output file: "(.*?)" \(id: ([\w.-]+), ([\w.+-]+\/[\w.+-]+), (\d+) bytes\)\]/g;

/**
 * The text with each note's id swapped for its new one (old -> new), as a
 * copy's outputs have ids of their own (a fork, an imported backup). A note
 * whose id is not in `ids` stays as it was.
 */
export function renameOutputNotes<T extends string | null>(text: T, ids: ReadonlyMap<string, string>): T {
  if (text == null || !ids.size) return text;
  return text.replace(NOTE, (note, _name, id: string) => {
    const to = ids.get(id);
    return to ? note.replace(`(id: ${id},`, `(id: ${to},`) : note;
  }) as T;
}

/** Every output a tool result names, in order. */
export function parseOutputNotes(text: unknown): OutputRef[] {
  return [...String(text ?? '').matchAll(NOTE)].map((m) => ({
    filename: m[1] as string, id: m[2] as string, mime: m[3] as string, size: Number(m[4])
  }));
}
