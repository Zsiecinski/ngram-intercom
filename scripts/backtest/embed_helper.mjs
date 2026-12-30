// Local sentence embeddings for the backtest article search. Uses the site's own embedder (a small model on this
// machine's CPU, nothing leaves the server). Reads one JSON object per line on stdin: {"p": "query"|"passage", "t": [texts]}
// and writes one JSON line back: [[numbers], ...].
import { createInterface } from 'node:readline';

const { createLocalEmbedder } = await import(process.env.NGRAM_EMBED ?? '/opt/ngram-intercom/dist/topics/embed.js');
const embedder = await createLocalEmbedder(process.env.DATA_DIR ?? '/var/lib/ngram-intercom');
process.stdout.write('ready\n');
for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const { p, t } = JSON.parse(line);
  const out = [];
  for (let i = 0; i < t.length; i += 8) {
    for (const v of await embedder.embed(t.slice(i, i + 8), p)) out.push(Array.from(v, (x) => Math.round(x * 10000) / 10000));
  }
  process.stdout.write(JSON.stringify(out) + '\n');
}
