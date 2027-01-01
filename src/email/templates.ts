import { acceptThisSite } from '../utils/acceptThis';

const wordmark = 'Reactlyve';
const preferences = `https://acceptthis.co.uk/#preferences/${acceptThisSite}`;
const support = 'support@reactlyve.com';
// The only variable destination is the worker's opaque, per-delivery opt-out.
const unsubscribeLink = /^https:\/\/api\.reactlyve\.com\/api\/email\/unsubscribe\/[a-f0-9]{64}$/;

// Fixed examples match the editable prompts in the frontend's marketing/occasions.ts.
// The template never receives a name, message, media URL or public sharing link.
const messages = {
  reaction_ready: {
    subject: 'Your reaction is ready to watch',
    body: 'A new video reaction is ready. Sign in to Reactlyve and open your message on the dashboard to watch it.',
    example: '',
    action: 'Open my dashboard',
    url: 'https://reactlyve.com/dashboard',
  },
  getting_started: {
    subject: 'Need inspiration for your first surprise?',
    body: 'Think of a birthday coming up. Start with a familiar detail, then save the surprise for the last line.',
    example: 'Happy birthday! Save me a slice of cake. I’m flying home on Friday!',
    action: 'Make this idea my own',
    url: 'https://reactlyve.com/create?idea=birthday-1',
  },
  next_surprise: {
    subject: 'Who would you surprise next?',
    body: 'Know someone who lives a little too far away for a film night? Pick a film you both love and send them an invitation.',
    example: 'Two sofas, one film. I’ve sent dinner to yours. Meet me on a call at eight?',
    action: 'Write my invitation',
    url: 'https://reactlyve.com/create?idea=long-distance-2',
  },
};

export type EmailKind = keyof typeof messages;

export function escapeHtml(text: string) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function renderEmail(kind: EmailKind, unsubscribeUrl: string) {
  if (typeof unsubscribeUrl !== 'string' || !unsubscribeLink.test(unsubscribeUrl)) return null;
  const { subject, body, example, action, url } = messages[kind];
  const quote = example && `“${example}”`;
  const alert = kind === 'reaction_ready';
  const reason = alert
    ? 'You asked Reactlyve to email you when a reaction is ready.'
    : 'You chose to receive personalised emails based on your Reactlyve activity.';
  const links = [
    { label: alert ? 'Turn off reaction alerts' : 'Unsubscribe from marketing emails', href: unsubscribeUrl },
    ...(alert ? [] : [{ label: 'Manage contact preferences', href: preferences }]),
    { label: support, href: 'mailto:' + support },
  ];
  const textContent = [
    wordmark, subject, body, quote, `${action}\n${url}`, reason,
    ...links.map(({ label, href }) => href.startsWith('mailto:') ? label : `${label}\n${href}`),
  ].filter(Boolean).join('\n\n');

  // Inline styles and a text wordmark keep the message usable with remote images blocked.
  const htmlContent = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#f5f3f4;color:#211d30">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5f3f4">
<tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;table-layout:fixed;word-wrap:break-word;overflow-wrap:anywhere;background:#ffffff;border-radius:16px;font-family:Arial,sans-serif;text-align:left">
<tr><td style="padding:28px 24px">
  <p style="margin:0 0 28px;font-size:22px;letter-spacing:-1px;font-weight:bold;color:#b91a43">${wordmark}</p>
  <h1 style="margin:0 0 16px;color:#211d30;font-size:28px;line-height:34px">${escapeHtml(subject)}</h1>
  <p style="margin:0;color:#464153;font-size:17px;line-height:26px">${escapeHtml(body)}</p>
  ${quote ? `<blockquote style="margin:20px 0 0;padding:16px;background:#fff1f3;border-left:3px solid #d62953;color:#65172e;font-size:17px;line-height:26px">${escapeHtml(quote)}</blockquote>` : ''}
  <p style="margin:24px 0 0"><a href="${escapeHtml(url)}" style="display:inline-block;background:#b91a43;border:12px solid #b91a43;border-radius:10px;color:#ffffff;padding:0 6px;font-size:16px;font-weight:bold;line-height:22px;text-decoration:none">${escapeHtml(action)}</a></p>
</td></tr>
<tr><td style="border-top:1px solid #e9e5e8;padding:20px 24px;color:#5e586b;font-size:14px;line-height:21px">
  <p style="margin:0 0 10px">${escapeHtml(reason)}</p>
  ${links.map(({ label, href }) => `<a style="color:#99193c;line-height:28px;text-decoration:underline" href="${escapeHtml(href)}">${escapeHtml(label)}</a>`).join('<br>')}
</td></tr></table>
</td></tr></table>
</body></html>`;
  return { subject, htmlContent, textContent };
}
