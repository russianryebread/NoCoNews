import { tracing } from 'cloudflare:workers';
import { Button } from './components/button';
import { mailConfigured, MailgunSendError, sendInvitationMail, sendSignInMail } from './mail';
import { cookieValue, InvalidForm, readForm, redirect } from './forms';
import { page, profileLink } from './html';
import { Author } from './components/content';
import { StackForm } from './components/form';

const sessionCookie = '__Host-session';
const confirmCookie = '__Host-confirm';
const sessionSeconds = 30 * 86400;
const cookieFlags = 'Path=/; HttpOnly; Secure; SameSite=Lax';

export type AppEnv = Env & { TURNSTILE_SECRET?: string; MAILGUN_API_KEY?: string };

export interface Member {
  id: number;
  username: string | null;
  role: 'member' | 'moderator' | 'admin';
}

export async function digest(value: string): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
    byte => byte.toString(16).padStart(2, '0')).join('');
}

function token(): string {
  return crypto.randomUUID() + crypto.randomUUID();
}

export async function currentMember(request: Request, db: D1Database): Promise<Member | null> {
  const session = cookieValue(request, sessionCookie);
  if (!session) return null;
  return db.prepare(`SELECT u.id, u.username, u.role FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.digest = ? AND s.expires_at > unixepoch() AND u.state = 'active'`)
    .bind(await digest(session)).first<Member>();
}

function validEmail(email: string): boolean {
  return email.length <= 254 && /^[^\s@<>,;:"()\[\]\\]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(email);
}

function configuredRecipient(env: AppEnv, email: string): boolean {
  return env.LOGIN_RECIPIENTS.split(',').some(recipient => recipient.trim().toLowerCase() === email);
}

async function allowed(env: AppEnv, email: string): Promise<boolean> {
  if (!validEmail(email)) return false;
  if (configuredRecipient(env, email)) return true;
  if (env.MAIL_PROVIDER !== 'mailgun') return false;
  return Boolean(await env.DB.prepare('SELECT 1 FROM member_invites WHERE email = ? AND revoked_at IS NULL').bind(email).first());
}

const inviteMessages = {
  sent: 'Invitation email sent.',
  already: 'An invitation email has already been sent to that address.',
  failed: 'The invitation email could not be sent. Wait a minute, then try the same address again.',
  invalid: 'Enter a valid email address.',
  unavailable: 'No email was sent. The address may already have an account, the invite may be restricted, or you may have reached your invitation limit.',
} as const;

type InviteOutcome = keyof typeof inviteMessages;

function inviteResult(outcome: InviteOutcome): Response {
  return redirect(`/account?invite=${outcome}#invite`);
}

async function invite(request: Request, env: AppEnv): Promise<Response> {
  const member = await currentMember(request, env.DB);
  if (!member) return redirect('/login');
  if (!member.username) return redirect('/account');
  if (env.MAIL_PROVIDER !== 'mailgun' || !env.PUBLIC_ORIGIN || !mailConfigured(env)) return inviteResult('unavailable');

  const form = await readForm(request);
  const email = form.get('email')?.trim().toLowerCase() ?? '';
  if (!validEmail(email)) return inviteResult('invalid');

  // Reserve a send before calling Mailgun so duplicate form submissions cannot send twice.
  const reserved = await env.DB.prepare(`INSERT INTO member_invites(email, inviter_id, email_attempt_at)
    SELECT ?, u.id, unixepoch() FROM users u
    WHERE u.id = ? AND u.state = 'active' AND u.username IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM users WHERE email = ?)
      AND ((SELECT count(*) FROM member_invites WHERE inviter_id = u.id AND created_at > unixepoch() - 86400) < 5
        OR EXISTS (SELECT 1 FROM member_invites WHERE email = ? AND inviter_id = u.id))
    ON CONFLICT(email) DO UPDATE SET email_attempt_at = excluded.email_attempt_at
    WHERE inviter_id = excluded.inviter_id AND revoked_at IS NULL AND email_sent_at IS NULL
      AND (email_attempt_at IS NULL OR email_attempt_at <= excluded.email_attempt_at - 60)`)
    .bind(email, member.id, email, email).run();

  if (!reserved.meta.changes) {
    const sent = await env.DB.prepare(`SELECT 1 FROM member_invites WHERE email = ? AND inviter_id = ?
      AND email_sent_at IS NOT NULL AND revoked_at IS NULL`).bind(email, member.id).first();
    return inviteResult(sent ? 'already' : 'unavailable');
  }

  try {
    await sendInvitationMail(env, email, env.SITE_NAME, member.username, new URL('/login', env.PUBLIC_ORIGIN));
  } catch {
    console.error({ event: 'invitation_email_failed' });
    return inviteResult('failed');
  }
  await env.DB.prepare('UPDATE member_invites SET email_sent_at = unixepoch() WHERE email = ? AND inviter_id = ?')
    .bind(email, member.id).run();
  return inviteResult('sent');
}

type SignInLogDetails = {
  stage?: string;
  provider?: string;
  failure_reason?: string;
  upstream_status?: number;
  send_duration_ms?: number;
};

function logSignIn(outcome: string, details: SignInLogDetails = {}): void {
  const failed = outcome === 'mail_failed' || outcome === 'request_failed' || outcome === 'not_configured';
  const event = {
    event: outcome === 'mail_failed' ? 'sign_in_email_failed' : 'sign_in_request',
    operation: 'sign_in',
    outcome,
    ...details,
  };
  const span = tracing.getActiveSpan();
  span?.setAttributes({
    'auth.sign_in.outcome': outcome,
    'auth.sign_in.stage': details.stage,
    'auth.sign_in.mail_provider': details.provider,
    'auth.sign_in.failure_reason': details.failure_reason,
    'auth.sign_in.upstream_status': details.upstream_status,
    'auth.sign_in.send_duration_ms': details.send_duration_ms,
  });
  if (failed) {
    span?.setStatus({ code: 'error' });
    console.error(event);
  } else {
    console.info(event);
  }
}

const turnstileErrorCodes = new Set([
  'missing-input-secret', 'invalid-input-secret', 'missing-input-response', 'invalid-input-response',
  'bad-request', 'timeout-or-duplicate', 'internal-error',
]);

async function requestLink(request: Request, env: AppEnv): Promise<Response> {
  const response = () => page('Check your inbox', '<h1>Check your inbox</h1><p>If your address is eligible, we’ll send a sign-in link.</p>');
  const retry = () => page('Verification required', '<h1>Could not verify your sign-in request</h1><p><a href="/login">Try signing in again</a></p>', 400);
  const finish = (outcome: string, result = response(), details: SignInLogDetails = {}) => {
    logSignIn(outcome, { stage, ...details });
    return result;
  };

  let stage = 'form';
  try {
    const form = await readForm(request);
    stage = 'ip_rate_limit';
    const { success } = await env.LOGIN_LIMIT.limit({ key: request.headers.get('CF-Connecting-IP') ?? 'unknown' });
    if (!success) return finish('ip_rate_limited', page('Try again later', '<h1>Too many sign-in requests</h1>', 429));

    stage = 'configuration';
    if (!env.TURNSTILE_SECRET || !env.TURNSTILE_SITE_KEY || !env.PUBLIC_ORIGIN || !mailConfigured(env)) {
      return finish('not_configured', page('Sign-in unavailable', '<h1>Sign-in has not been configured</h1>', 503));
    }

    stage = 'turnstile';
    const challenge = form.get('cf-turnstile-response');
    if (!challenge || challenge.length > 2048) return finish('turnstile_token_invalid', retry());
    const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: env.TURNSTILE_SECRET, response: challenge }),
    });
    const result = await verification.json<{ success?: boolean; hostname?: string; 'error-codes'?: string[] }>();
    if (!result.success) {
      const codes = result['error-codes'];
      const reason = Array.isArray(codes) ? codes.find(code => turnstileErrorCodes.has(code)) : undefined;
      return finish('turnstile_rejected', retry(), { failure_reason: reason, upstream_status: verification.status });
    }
    if (result.hostname !== new URL(env.PUBLIC_ORIGIN).hostname) return finish('turnstile_hostname_mismatch', retry());

    stage = 'eligibility';
    const email = form.get('email')?.trim().toLowerCase() ?? '';
    if (!await allowed(env, email)) return finish('email_ineligible');

    stage = 'email_rate_limit';
    const now = Math.floor(Date.now() / 1000);
    const quota = await env.DB.prepare(`INSERT INTO login_quotas(email, last_request, day, sent)
      VALUES (?, ?, ?, 1) ON CONFLICT(email) DO UPDATE
      SET last_request = excluded.last_request, day = excluded.day,
        sent = CASE WHEN day = excluded.day THEN sent + 1 ELSE 1 END
      WHERE last_request <= excluded.last_request - 60 AND (day <> excluded.day OR sent < 5)`)
      .bind(email, now, Math.floor(now / 86400)).run();
    if (!quota.meta.changes) return finish('email_rate_limited');

    stage = 'create_challenge';
    const raw = token();
    const hashed = await digest(raw);
    await env.DB.prepare('INSERT INTO login_challenges VALUES (?, ?, ?)').bind(hashed, email, now + 900).run();
    const link = new URL('/auth/confirm', env.PUBLIC_ORIGIN);
    link.searchParams.set('token', raw);

    stage = 'send_email';
    const started = performance.now();
    try {
      await sendSignInMail(env, email, link);
    } catch (error) {
      const sendDurationMs = Math.round(performance.now() - started);
      const status = error instanceof MailgunSendError ? error.status : undefined;
      let reason = 'send_error';
      if (status !== undefined) reason = 'http_error';
      else if (error instanceof DOMException && error.name === 'TimeoutError') reason = 'timeout';
      logSignIn('mail_failed', {
        stage,
        provider: env.MAIL_PROVIDER,
        failure_reason: reason,
        upstream_status: status,
        send_duration_ms: sendDurationMs,
      });
      stage = 'delete_challenge';
      await env.DB.prepare('DELETE FROM login_challenges WHERE digest = ?').bind(hashed).run();
      return response();
    }
    return finish('mail_accepted', response(), {
      provider: env.MAIL_PROVIDER,
      send_duration_ms: Math.round(performance.now() - started),
    });
  } catch (error) {
    logSignIn(error instanceof InvalidForm ? 'invalid_form' : 'request_failed', { stage });
    throw error;
  }
}

async function confirm(env: AppEnv, request: Request, form: URLSearchParams): Promise<Response> {
  const raw = form.get('token');
  const csrf = cookieValue(request, confirmCookie);
  if (!raw || raw.length !== 72 || !csrf || csrf !== form.get('csrf')) throw new InvalidForm();
  const hashed = await digest(raw);
  const challenge = await env.DB.prepare('SELECT email FROM login_challenges WHERE digest = ? AND expires_at > unixepoch()')
    .bind(hashed).first<{ email: string }>();
  const expired = () => page('Link expired', '<h1>Link expired or already used</h1><p><a href="/login">Request a new link</a></p>', 400);
  if (!challenge || !await allowed(env, challenge.email)) return expired();

  const session = token();
  const match = `SELECT email FROM login_challenges WHERE digest = ? AND expires_at > unixepoch()
    ${configuredRecipient(env, challenge.email) ? '' : `AND EXISTS (
      SELECT 1 FROM member_invites WHERE email = login_challenges.email AND revoked_at IS NULL)`}`;
  const results = await env.DB.batch([
    env.DB.prepare(`INSERT OR IGNORE INTO users(email) ${match}`).bind(hashed),
    env.DB.prepare(`INSERT OR IGNORE INTO admin_bootstrap(id, user_id) SELECT 1, id FROM users
      WHERE email = ? AND email IN (${match}) AND state = 'active'`)
      .bind(env.ADMIN_EMAIL.trim().toLowerCase(), hashed),
    env.DB.prepare(`INSERT INTO sessions(digest, user_id, expires_at)
      SELECT ?, id, unixepoch() + ? FROM users WHERE state = 'active' AND email IN (${match})`)
      .bind(await digest(session), sessionSeconds, hashed),
    env.DB.prepare('DELETE FROM login_challenges WHERE digest = ?').bind(hashed),
  ]);
  if (!results[2].meta.changes) return expired();
  const response = redirect('/account', `${sessionCookie}=${session}; ${cookieFlags}; Max-Age=${sessionSeconds}`);
  response.headers.append('Set-Cookie', `${confirmCookie}=; ${cookieFlags}; Max-Age=0`);
  return response;
}

function InviteFeedback({ outcome }: { outcome: string | null }) {
  if (outcome && Object.hasOwn(inviteMessages, outcome)) {
    return <p role={outcome === 'sent' || outcome === 'already' ? 'status' : 'alert'}>
      {inviteMessages[outcome as InviteOutcome]}
    </p>;
  }
  return <p>Enter their email address. We’ll send them an invitation with a link to set up their account.</p>;
}

export async function auth(request: Request, env: AppEnv, url: URL): Promise<Response | undefined> {
  if (request.method === 'GET') {
    if (url.pathname === '/login') {
      if (!env.TURNSTILE_SITE_KEY) return page('Sign in', '<h1>Sign in</h1><p>Sign-in is not configured yet.</p>', 503);
      const response = page('Sign in', (<>
        <section class="auth-panel" aria-labelledby="sign-in-title">
          <h1 id="sign-in-title">Sign in</h1>
          <p>Use the email address on your invitation.</p>
          <StackForm action="/auth/request">
            <label for="sign-in-email">Email address
              <input id="sign-in-email" type="email" name="email" autocomplete="email" maxlength={254} required />
            </label>
            <div class="cf-turnstile" data-size="flexible" data-theme="auto" data-sitekey={env.TURNSTILE_SITE_KEY} />
            <Button tone="primary">Send sign-in link</Button>
          </StackForm>
        </section>
        <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer />
      </>).toString());
      response.headers.set('Content-Security-Policy', response.headers.get('Content-Security-Policy')?.replace(
        "script-src 'self'", "script-src 'self' https://challenges.cloudflare.com") +
        "; frame-src https://challenges.cloudflare.com");
      return response;
    }
    if (url.pathname === '/auth/confirm') {
      const raw = url.searchParams.get('token') ?? '';
      if (!/^[a-f0-9-]{72}$/.test(raw)) throw new InvalidForm();
      const csrf = token();
      const response = page('Confirm sign-in', (<>
        <h1>Confirm sign-in</h1>
        <StackForm action="/auth/confirm">
          <input type="hidden" name="token" value={raw} />
          <input type="hidden" name="csrf" value={csrf} />
          <Button tone="primary">Sign in</Button>
        </StackForm>
      </>).toString());
      response.headers.set('Set-Cookie', `${confirmCookie}=${csrf}; ${cookieFlags}; Max-Age=900`);
      return response;
    }
    if (url.pathname === '/account') {
      const member = await currentMember(request, env.DB);
      if (!member) return redirect('/login');
      return page('Account', (<>
        <h1>Account</h1>
        {url.searchParams.has('reported') && <p role="status">Report received.</p>}
        <div class="account-layout">
          <div class="account-settings">
            <section aria-labelledby="account-profile-title">
              <h2 id="account-profile-title">Profile</h2>
              {member.username
                ? <p><Author username={member.username} /> · <a href={profileLink(member.username)}>Edit bio</a></p>
                : <StackForm action="/account">
                    <label>Username <input name="username" required maxlength={24} /></label>
                    <Button>Save username</Button>
                  </StackForm>}
            </section>
            {member.role !== 'member' && <section aria-labelledby="account-admin-title">
              <h2 id="account-admin-title">{member.role === 'admin' ? 'Administration' : 'Moderation'}</h2>
              <ul class="account-links">
                <li><a href="/moderation">Moderation workspace</a></li>
                {member.role === 'admin' && <li><a href="/admin/appearance">Appearance</a></li>}
              </ul>
            </section>}
            <form method="post" action="/auth/logout"><Button>Sign out</Button></form>
          </div>
          {member.username && env.MAIL_PROVIDER === 'mailgun' && mailConfigured(env) &&
            <section id="invite" class="invite-card" aria-labelledby="invite-title">
              <h2 id="invite-title">Invite someone</h2>
              <InviteFeedback outcome={url.searchParams.get('invite')} />
              <StackForm action="/account/invite">
                <label>Email address <input type="email" name="email" autocomplete="off" maxlength={254} required /></label>
                <Button>Invite</Button>
              </StackForm>
            </section>}
        </div>
      </>).toString());
    }
  }
  if (request.method !== 'POST') return;
  if (url.pathname === '/account/invite') return invite(request, env);
  if (url.pathname === '/auth/request') return requestLink(request, env);
  if (url.pathname === '/auth/confirm') return confirm(env, request, await readForm(request));
  if (url.pathname === '/auth/logout') {
    await readForm(request);
    const session = cookieValue(request, sessionCookie);
    if (session) await env.DB.prepare('DELETE FROM sessions WHERE digest = ?').bind(await digest(session)).run();
    return redirect('/', `${sessionCookie}=; ${cookieFlags}; Max-Age=0`);
  }
  if (url.pathname === '/account') {
    const form = await readForm(request);
    const member = await currentMember(request, env.DB);
    if (!member) return redirect('/login');
    if (member.username) return redirect('/account');
    const username = form.get('username')?.trim() ?? '';
    if (!/^[a-zA-Z0-9_]{3,24}$/.test(username)) {
      return page('Invalid username', '<h1>Use 3–24 letters, digits, or underscores</h1><a href="/account">Try again</a>', 400);
    }
    const result = await env.DB.prepare("UPDATE OR IGNORE users SET username = ? WHERE id = ? AND username IS NULL AND state = 'active'")
      .bind(username, member.id).run();
    if (!result.meta.changes) return page('Username unavailable', '<h1>Username unavailable</h1><a href="/account">Try again</a>', 409);
    return redirect('/account');
  }
}
