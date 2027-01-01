import { createServer } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';

export async function layoutProvider() {
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'layout-model', context_window: 128000 }, { id: 'example-art', name: 'Canvas studio', endpoints: ['/v1/chat/completions'],
        architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] }, supported_parameters: { input_references: { min: 0, max: 3 } } }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { messages } = JSON.parse(body);
    const question = JSON.stringify(messages.findLast((message) => message.role === 'user')?.content ?? '');
    const send = (delta, usage) => {
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }], usage })}\n\n`);
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if (question.includes('long layout reply')) {
      for (let i = 0; i < 16; i++) {
        send({ content: `Paragraph ${i + 1}. The reply keeps growing while someone reads an earlier message.\n\n` });
        await pause(40);
      }
    } else {
      send({ content: 'A reply that stays in place.' });
    }
    await pause(350);
    send({}, { prompt_tokens: 300, completion_tokens: 8 });
    await pause(350);
    res.end('data: [DONE]\n\n');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/v1`, close: () => server.close() };
}
