import { extname } from 'node:path';
import { GENERATE_IMAGE } from '../../shared/image_models.ts';
import { outputNote } from '../../shared/output_note.ts';
import { generateImage, type GeneratedImage } from '../files/image_generation.ts';
import type { Store } from '../store/index.ts';
import type { ToolArgs, ToolContext, ToolDef } from './types.ts';

/**
 * create_file and generate_image -- the model's outputs. Each stores a file in
 * the chat (store.outputs) and answers with an output note, which the page
 * draws as a card under the answer: open, step through, download. The model
 * reads the same note, so it can refer to the file without repeating it.
 */

export const CREATE_FILE = 'create_file';
export { GENERATE_IMAGE };

/** What the model may write, by extension: text formats only, nothing that needs a library to make. */
const FILE_TYPES: Record<string, string> = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.txt': 'text/plain',
  '.html': 'text/html', '.htm': 'text/html', '.css': 'text/css', '.svg': 'image/svg+xml',
  '.csv': 'text/csv', '.tsv': 'text/tab-separated-values', '.json': 'application/json',
  '.xml': 'application/xml', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.ics': 'text/calendar', '.tex': 'text/plain', '.sql': 'text/plain', '.sh': 'text/plain',
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain', '.py': 'text/plain',
  '.rb': 'text/plain', '.go': 'text/plain', '.rs': 'text/plain', '.java': 'text/plain',
  '.c': 'text/plain', '.h': 'text/plain', '.cpp': 'text/plain', '.cs': 'text/plain',
  '.php': 'text/plain', '.swift': 'text/plain', '.kt': 'text/plain', '.toml': 'text/plain',
  '.ini': 'text/plain', '.log': 'text/plain'
};
export const MAX_FILE_CHARS = 1_000_000;

/** What a file the model wrote is, by its name's extension; null for one create_file does not make. */
export const fileTypeOf = (filename: string): string | null => FILE_TYPES[extname(filename).toLowerCase()] ?? null;

const shown = 'The user sees it as a file card under your answer, where they can open and download it;'
  + ' do not paste its contents into your answer again.';

/** A safe file name: no folders, no control characters, at most 120 characters. */
export function cleanName(raw: unknown): string {
  const base = String(raw ?? '').split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return base.slice(-120);
}

export function createFileToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: CREATE_FILE,
      description: [
        'Create a file the user can open and download: a report, a table, a page, code, a diagram.',
        'Use it when the user asks for a file, or when the result is something they will keep or',
        'use elsewhere (a CSV to import, an HTML page, a script); answer short things in the chat.',
        '',
        `Text formats only, chosen by the extension: ${Object.keys(FILE_TYPES).join(' ')}.`,
        'For an image, write an .svg, or use generate_image when it is offered.',
        'Calling it again with the same name makes a new version; the user keeps both.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          filename: { type: 'string', description: 'Name with extension, e.g. "q3-summary.md" or "prices.csv". No folders.' },
          content: { type: 'string', description: 'The complete file contents.' }
        },
        required: ['filename', 'content']
      }
    }
  };
}

export function callCreateFile(args: ToolArgs, { store, chatId }: Pick<ToolContext, 'chatId'> & { store: Store }): string {
  const filename = typeof args?.filename === 'string' ? cleanName(args.filename) : '';
  const ext = extname(filename).toLowerCase();
  // extname('.md') is '': a bare extension is a hidden file's name, not a name with a type.
  if (!filename || !ext) return 'Error: filename is required, with an extension, e.g. "notes.md".';
  const mime = FILE_TYPES[ext];
  if (!mime) return `Error: "${ext}" files are not supported. Use one of: ${Object.keys(FILE_TYPES).join(' ')}.`;
  if (typeof args?.content !== 'string') return 'Error: content is required, as a string.';
  if (args.content.length > MAX_FILE_CHARS) return `Error: content is longer than ${MAX_FILE_CHARS.toLocaleString('en-US')} characters. Split it into several files.`;
  const out = store.outputs.add(chatId, { kind: 'file', filename, mime, data: Buffer.from(args.content, 'utf8') });
  return `${outputNote(out)}\nCreated ${filename}. ${shown}`;
}

export function generateImageToolDef(): ToolDef {
  return {
    type: 'function',
    function: {
      name: GENERATE_IMAGE,
      description: [
        'Generate a picture from a description with the image model, and show it to the user.',
        'Use it when the user asks for an image, illustration, logo, mock-up or similar. Describe',
        'the subject, style, composition and any text in the image fully: the image model sees only',
        'this prompt, not the conversation. For a diagram or chart, an .svg via create_file is',
        'usually clearer.'
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          prompt: { type: 'string', description: 'The full description of the picture.' },
          filename: { type: 'string', description: 'Optional short name without extension, e.g. "fox-logo".' },
          size: { type: 'string', description: 'Optional, e.g. "1024x1024" or "1536x1024". Leave out for the default.' }
        },
        required: ['prompt']
      }
    }
  };
}

const EXT: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };

export async function callGenerateImage(args: ToolArgs, { store, chatId, generate }: Pick<ToolContext, 'chatId'> & {
  store: Store; generate: (prompt: string, opts: { size?: string }) => Promise<GeneratedImage>;
}): Promise<string> {
  const prompt = String(args?.prompt ?? '').trim();
  if (!prompt) return 'Error: prompt is required.';
  const size = typeof args?.size === 'string' && /^\d{2,5}x\d{2,5}$/.test(args.size) ? args.size : undefined;
  let image: GeneratedImage;
  try { image = await generate(prompt, { size }); }
  catch (err) { return `Error: the image could not be generated (${err.message}).`; }
  const stem = cleanName(args?.filename).replace(/\.[a-z0-9]+$/i, '') || 'image';
  const out = store.outputs.add(chatId, { kind: 'image', filename: `${stem}${EXT[image.mime]}`, mime: image.mime, data: image.data });
  return `${outputNote(out)}\nGenerated the image. ${shown}`;
}

export { generateImage };
