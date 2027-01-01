import { acceptThisSite } from './acceptThis';
import { requestAcceptThisSignup } from './acceptThisTokens';

type MarketingResult = 'confirmed' | 'requested' | 'unchanged' | 'unavailable';
const emailOptions = ['email', 'updates', 'reminders'];
const purposes = [...emailOptions, 'sms', 'profiling', 'partners'];

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function version(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

// Only the public form fields may cross the API boundary. Unknown purposes
// require review before this signup UI can offer them.
function parseForm(data: unknown) {
  if (!record(data) || data.domain !== 'reactlyve.com' ||
      !version(data.form) || !version(data.privacy) ||
      !(data.days === 0 || version(data.days)) || !record(data.labels)) return null;
  const { domain, form, privacy, days, labels } = data;
  if (!Object.keys(labels).some(key => emailOptions.includes(key)) ||
      !Object.entries(labels).every(([key, text]) => purposes.includes(key) &&
        typeof text === 'string' && text.trim().length > 0 && text.length <= 180)) return null;
  return { domain, form, privacy, days, labels };
}

export async function loadSignupForm() {
  const response = await requestAcceptThisSignup({ method: 'GET', signal: AbortSignal.timeout(3500) });
  if (response.status !== 200) {
    await response.body?.cancel();
    return null;
  }
  return parseForm(await response.json());
}

function selection(snapshot: unknown, input: unknown) {
  const shown = parseForm(snapshot);
  if (!shown || !record(input) || input.form !== shown.form || input.privacy !== shown.privacy ||
      Object.keys(input).some(key => !['form', 'privacy', 'choices'].includes(key))) return null;
  const { choices } = input;
  const keys = Object.keys(shown.labels);
  if (!record(choices) || Object.keys(choices).length !== keys.length ||
      !keys.every(key => typeof choices[key] === 'boolean' &&
        (emailOptions.includes(key) || choices[key] === false)) ||
      !keys.some(key => choices[key] === true)) return null;
  return { form: shown.form, privacy: shown.privacy, choices };
}

async function deliver(
  email: string, authoritative: boolean, snapshot: unknown, input: unknown, signal: AbortSignal
): Promise<MarketingResult> {
  const selected = selection(snapshot, input);
  if (!selected || typeof email !== 'string' || !email.trim()) return 'unavailable';
  const submission = { email, ...selected };
  // Only the private route can assert ownership. The public route only
  // requests a link and requires a separate explicit confirmation by email.
  const response = authoritative
    ? await requestAcceptThisSignup({
        method: 'POST', body: JSON.stringify({ ...submission, confirmed: true }), signal,
      })
    : await fetch(`https://api.acceptthis.co.uk/signup/${acceptThisSite}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://reactlyve.com' },
        body: JSON.stringify(submission), redirect: 'error', credentials: 'omit', cache: 'no-store', signal,
      });
  if (authoritative && response.status === 201) {
    const receipt = await response.json();
    return typeof receipt?.id === 'string' && receipt.id.length > 0 && version(receipt.stamp) &&
      receipt.revision === 1 && (receipt.expires === null || version(receipt.expires))
      ? 'confirmed' : 'unavailable';
  }
  await response.body?.cancel();
  if (!authoritative && response.status === 202) return 'requested';
  // A retained choice (including withdrawal), paused form or stale version
  // must never prompt a resubmission, upgraded version or second channel.
  return response.status === 409 ? 'unchanged' : 'unavailable';
}

// Bound even a stalled token-store read. A timed-out POST may already have
// succeeded, so do not enqueue or retry an ambiguous result.
export async function submitSignupConsent(
  email: string, authoritative: boolean, snapshot: unknown, input: unknown
): Promise<MarketingResult> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const deadline = new Promise<MarketingResult>(resolve => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('unavailable');
      }, 2500);
    });
    return await Promise.race([deliver(email, authoritative, snapshot, input, controller.signal), deadline]);
  } catch {
    return 'unavailable';
  } finally {
    clearTimeout(timer);
  }
}
