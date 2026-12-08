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

/** Every output a tool result names, in order. */
export function parseOutputNotes(text: unknown): OutputRef[] {
  return [...String(text ?? '').matchAll(NOTE)].map((m) => ({
    filename: m[1] as string, id: m[2] as string, mime: m[3] as string, size: Number(m[4])
  }));
}
