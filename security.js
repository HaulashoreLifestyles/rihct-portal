// Sign-in protection helpers shared by the sign-in screens in app.js.

// Cloudflare Turnstile site key (public by design). Leave empty until CAPTCHA is set up:
// 1. put the site key here and publish the app, 2. only then switch CAPTCHA on in Supabase
// (Authentication > Bot and Abuse Protection) with the matching secret key.
// The other way round would lock everyone out of signing in.
export const TURNSTILE_SITE_KEY = '';

let capToken = '', capWidget = null, capScript = null;
const loadTurnstile = () => capScript ||= new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  s.onload = resolve;
  s.onerror = () => { capScript = null; s.remove(); reject(new Error('The "are you human" check could not load. Check your signal and try again.')); };
  document.head.append(s);
});
// draws the check into el; the sign-in screen is redrawn often, so each draw gets a new widget
export async function mountCaptcha(el, onError) {
  capToken = ''; capWidget = null;
  if (!TURNSTILE_SITE_KEY || !el) return;
  try {
    await loadTurnstile();
    if (!el.isConnected) return;
    capWidget = window.turnstile.render(el, {
      sitekey: TURNSTILE_SITE_KEY,
      callback: t => { capToken = t; },
      'expired-callback': () => { capToken = ''; },
      'error-callback': () => { capToken = ''; },
    });
  } catch (e) { onError?.(e.message); }
}
// a token works once, so taking it also asks for the next one
export function takeCaptcha() {
  if (!TURNSTILE_SITE_KEY) return {};
  if (!capToken) throw new Error('Please wait for the "are you human" check to finish, then try again.');
  const captchaToken = capToken;
  capToken = ''; if (capWidget != null) window.turnstile.reset(capWidget);
  return { captchaToken };
}

// Has this password turned up in a known leak? Asks haveibeenpwned.com with only the first 5 characters
// of the password's SHA-1 hash, so the password itself never leaves the phone.
// Returns false if the service can't be reached: a check that is down shouldn't block anyone.
export async function passwordLeaked(password) {
  try {
    const d = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(password));
    const hex = [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const res = await fetch(`https://api.pwnedpasswords.com/range/${hex.slice(0, 5)}`, { headers: { 'Add-Padding': 'true' }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) return false;
    return (await res.text()).split(/\r?\n/).some(l => { const [h, n] = l.split(':'); return h === hex.slice(5) && +n > 0; });
  } catch { return false; }
}
