import { page } from './html';

const origin = 'https://challenges.cloudflare.com';

export function Turnstile({ siteKey, action }: { siteKey: string; action: string }) {
  return <div class="cf-turnstile" data-size="flexible" data-theme="auto" data-sitekey={siteKey} data-action={action} />;
}

export function turnstilePage(title: string, content: string, status = 200): Response {
  const script = (<script src={`${origin}/turnstile/v0/api.js`} async defer />).toString();
  const response = page(title, content + script, status);
  const policy = response.headers.get('Content-Security-Policy')!;
  response.headers.set('Content-Security-Policy',
    policy.replace("script-src 'self'", `script-src 'self' ${origin}`) + `; frame-src ${origin}`);
  return response;
}

export async function verifyTurnstile(secret: string, challenge: string) {
  const verification = await fetch(`${origin}/turnstile/v0/siteverify`, {
    method: 'POST',
    body: new URLSearchParams({ secret, response: challenge }),
  });
  const result = await verification.json<{ success?: boolean; hostname?: string; action?: string; 'error-codes'?: string[] }>();
  return { result, status: verification.status };
}
