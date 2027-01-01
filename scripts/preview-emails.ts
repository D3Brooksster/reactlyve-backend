import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { escapeHtml, renderEmail } from '../src/email/templates';

// Render locally without loading a worker, provider, account or delivery record.
const output = join(__dirname, '..', 'build', 'email-previews');
const unsubscribe = 'https://api.reactlyve.com/api/email/unsubscribe/' + '0'.repeat(64);
const samples = [
  ['reaction_ready', 'Reaction alert'],
  ['getting_started', 'First suggestion'],
  ['next_surprise', 'Follow-up suggestion'],
] as const;

const rows = samples.map(([kind, label]) => {
  const email = renderEmail(kind, unsubscribe);
  const body = email?.htmlContent.match(/<body[^>]*>([\s\S]*)<\/body>/)?.[1];
  if (!email || !body) throw new Error('Missing email preview');
  // Keep the inline layout but replace every action, including mailto, with text.
  const card = body.replace(/<a\b/g, '<span').replace(/<\/a>/g, '</span>').replace(/ href="[^"]*"/g, '');
  const plain = escapeHtml(email.textContent).replace(/https:\/\//g, 'https[:]//');
  return `<section><h2>${label}</h2><div class="pair">
    <div><h3>HTML</h3><div inert>${card}</div></div>
    <div><h3>Plain text</h3><pre inert>${plain}</pre></div>
  </div></section>`;
}).join('\n');
if (/<(?:a|form|img|script|iframe)\b|\b(?:href|src|action)\s*=|url\(/i.test(rows)) {
  throw new Error('Unexpected active content in email preview');
}

mkdirSync(output, { recursive: true });
for (const [device, width] of [['Mobile', 360], ['Desktop', 680]] as const) {
  const page = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="format-detection" content="telephone=no,email=no,address=no,url=no">
<title>Reactlyve · ${device} email previews</title>
<style>
body{margin:0 auto;padding:32px 12px;max-width:${width * 2 + 24}px;font:16px/1.5 Arial,sans-serif;color:#211d30}
header strong,h3{color:#99193c}header h1{margin:4px 0;font-size:28px}header p{margin:0;color:#5e586b}
section{margin:32px 0;border-top:1px solid #e9e5e8}h2{font-size:20px;margin:16px 0 4px}
h3{font-size:14px;margin:0 0 8px}.pair{display:flex;gap:24px;flex-wrap:wrap}
.pair>div{width:${width}px;max-width:100%;min-width:0}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f5f3f4;padding:20px;margin:0;font:15px/1.5 monospace}
</style></head><body>
<header><strong>Reactlyve</strong><h1>${device} email previews · ${width} px</h1>
<p>Offline samples with inactive links and a synthetic opt-out code.</p></header>
${rows}
</body></html>`;
  writeFileSync(join(output, device.toLowerCase() + '.html'), page);
}
