import { configuredRecipient, currentMember, validEmail, type AppEnv } from './auth';
import { Button } from './components/button';
import { Author, RelativeTime } from './components/content';
import { StackForm } from './components/form';
import { InvalidForm, readForm, redirect } from './forms';
import { page } from './html';
import { deliverInvitation, mailConfigured } from './mail';
import { Turnstile, turnstilePage, verifyTurnstile } from './turnstile';

const publicPath = '/request-invite';
const adminPath = '/admin/invite-requests';
const turnstileAction = 'request_invite';
const admin = "SELECT id FROM users WHERE id = ? AND state = 'active' AND role = 'admin'";

function requestForm(siteKey: string, error?: string): Response {
  return turnstilePage('Request an invite', (
    <section class="auth-panel" aria-labelledby="invite-request-title">
      <h1 id="invite-request-title">Request an invite</h1>
      <p>If your request is approved, we’ll email you an invitation.</p>
      {error && <p role="alert">{error}</p>}
      <StackForm action={publicPath}>
        <label>Email address <input type="email" name="email" autocomplete="email" maxlength={254} required /></label>
        <Turnstile siteKey={siteKey} action={turnstileAction} />
        <Button tone="primary">Request invite</Button>
      </StackForm>
      <p class="auth-alt">Already invited? <a href="/login">Sign in</a></p>
    </section>
  ).toString(), error ? 400 : 200);
}

async function publicRequest(request: Request, env: AppEnv, url: URL): Promise<Response> {
  if (env.MAIL_PROVIDER !== 'mailgun' || !env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET || !env.PUBLIC_ORIGIN) {
    return page('Invite requests unavailable', '<h1>Invite requests are unavailable</h1>', 503);
  }
  if (request.method === 'GET') {
    if (url.searchParams.has('submitted')) {
      return page('Invite request received', '<h1>Invite request received</h1><p>If your request is approved, we’ll email you an invitation.</p><p><a href="/login">Back to sign in</a></p>');
    }
    return requestForm(env.TURNSTILE_SITE_KEY);
  }
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });

  const form = await readForm(request);
  const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
  const { success } = await env.LOGIN_LIMIT.limit({ key: `invite-request:${ip}` });
  if (!success) return page('Try again later', '<h1>Too many invite requests</h1><p><a href="/request-invite">Try again later</a></p>', 429);

  const email = form.get('email')?.trim().toLowerCase() ?? '';
  if (!validEmail(email)) return requestForm(env.TURNSTILE_SITE_KEY, 'Enter a valid email address.');

  const challenge = form.get('cf-turnstile-response');
  const verificationError = 'Could not verify your request. Please try again.';
  if (!challenge || challenge.length > 2048) return requestForm(env.TURNSTILE_SITE_KEY, verificationError);
  const { result } = await verifyTurnstile(env.TURNSTILE_SECRET, challenge);
  if (result.success !== true || result.hostname !== new URL(env.PUBLIC_ORIGIN).hostname || result.action !== turnstileAction) {
    return requestForm(env.TURNSTILE_SITE_KEY, verificationError);
  }

  if (!configuredRecipient(env, email)) {
    await env.DB.prepare(`INSERT INTO invite_requests(email) SELECT ?
      WHERE NOT EXISTS (SELECT 1 FROM users WHERE email = ?)
        AND NOT EXISTS (SELECT 1 FROM member_invites WHERE email = ?)
      ON CONFLICT(email) DO NOTHING`).bind(email, email, email).run();
  }
  return redirect(`${publicPath}?submitted=1`);
}

const statuses = { pending: 'Pending', approved: 'Approved', declined: 'Declined' } as const;
type Status = keyof typeof statuses;

interface InviteRequest {
  id: number;
  email: string;
  created_at: number;
  reviewed_at: number | null;
  reviewer: string | null;
  email_sent_at: number | null;
  revoked_at: number | null;
  account_id: number | null;
}

const feedback = {
  sent: 'Request approved. The mail provider accepted the invitation email.',
  retried: 'The mail provider accepted the invitation email.',
  approved: 'Request approved.',
  declined: 'Request declined.',
  reopened: 'Request moved back to Pending.',
  failed: 'The invitation email could not be sent. Wait a minute, then retry from this page.',
  mail_unavailable: 'Invitation email is unavailable. You can retry when mail is configured.',
  unavailable: 'This action is no longer available. The request may have changed or a send may already be in progress.',
} as const;
type Feedback = keyof typeof feedback;

function queueResult(status: Status, notice: Feedback): Response {
  return redirect(`${adminPath}?status=${status}&notice=${notice}`);
}

function deliveryStatus(item: InviteRequest): string {
  if (item.account_id !== null) return 'Account created';
  if (item.revoked_at !== null) return 'Invitation revoked';
  if (item.email_sent_at !== null) return 'Invitation email accepted';
  return 'Invitation email pending';
}

function reviewActions(status: Status, item: InviteRequest) {
  if (status === 'approved' && (item.account_id !== null || item.revoked_at !== null || item.email_sent_at !== null)) return null;
  return <StackForm action={adminPath}>
    <input type="hidden" name="id" value={item.id} />
    {status === 'pending' && <div class="moderation-buttons">
      <Button tone="primary" name="action" value="approve">Approve and send invite</Button>
      <Button name="action" value="decline">Decline</Button>
    </div>}
    {status === 'declined' && <Button name="action" value="reopen">Reopen request</Button>}
    {status === 'approved' && <Button name="action" value="retry">Retry invitation email</Button>}
  </StackForm>;
}

async function queue(db: D1Database, adminId: number, url: URL): Promise<Response> {
  const status = url.searchParams.get('status') ?? 'pending';
  if (status !== 'pending' && status !== 'approved' && status !== 'declined') throw new InvalidForm();
  const before = Number(url.searchParams.get('before') ?? Number.MAX_SAFE_INTEGER);
  if (!Number.isSafeInteger(before) || before < 1) throw new InvalidForm();
  const notice = url.searchParams.get('notice') ?? '';
  const message = Object.hasOwn(feedback, notice) ? feedback[notice as Feedback] : undefined;
  const { results } = await db.prepare(`SELECT r.id, r.email, r.created_at, r.reviewed_at, reviewer.username AS reviewer,
      i.email_sent_at, i.revoked_at, recipient.id AS account_id
    FROM invite_requests r
    LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
    LEFT JOIN member_invites i ON i.email = r.email
    LEFT JOIN users recipient ON recipient.email = r.email
    WHERE r.status = ? AND r.id < ? AND EXISTS (${admin})
    ORDER BY r.id DESC LIMIT 26`).bind(status, before, adminId).all<InviteRequest>();
  const items = results.slice(0, 25);

  return page('Invite requests', (<>
    <h1>Invite requests</h1>
    <p><a href="/moderation/invitations">Manage issued invitations</a></p>
    <nav aria-label="Invite request status">{Object.entries(statuses).map(([value, label]) =>
      <a href={`${adminPath}?status=${value}`} aria-current={value === status ? 'page' : undefined}>{label}</a>)}</nav>
    {message && <p role="status">{message}</p>}
    {!items.length && <p>No {status} requests.</p>}
    {items.map(item => <article class="moderation-item">
      <strong>{item.email}</strong>
      <div class="metadata">Requested <RelativeTime seconds={item.created_at} />
        {item.reviewed_at !== null && <> · Reviewed <RelativeTime seconds={item.reviewed_at} />
          {item.reviewer && <> by <Author username={item.reviewer} /></>}</>}
      </div>
      {status === 'approved' && <p>{deliveryStatus(item)}</p>}
      {reviewActions(status, item)}
    </article>)}
    {results.length > items.length &&
      <p><a href={`${adminPath}?status=${status}&before=${items[24].id}`}>Older requests</a></p>}
  </>).toString());
}

async function sendApprovedInvitation(env: AppEnv, adminId: number, id: number, retry: boolean): Promise<Response> {
  if (!mailConfigured(env) || env.MAIL_PROVIDER !== 'mailgun' || !env.PUBLIC_ORIGIN) {
    return queueResult('approved', 'mail_unavailable');
  }

  // Share the existing invitation delivery reservation so concurrent actions cannot both send.
  const reserved = await env.DB.prepare(`UPDATE member_invites SET email_attempt_at = unixepoch()
    WHERE email = (SELECT email FROM invite_requests WHERE id = ? AND status = 'approved')
      AND revoked_at IS NULL AND email_sent_at IS NULL
      AND (email_attempt_at IS NULL OR email_attempt_at <= unixepoch() - 60)
      AND NOT EXISTS (SELECT 1 FROM users WHERE email = member_invites.email)
      AND EXISTS (${admin}) RETURNING email`).bind(id, adminId).first<{ email: string }>();
  if (!reserved) return queueResult('approved', retry ? 'unavailable' : 'approved');

  const sent = await deliverInvitation(env, reserved.email, `Your request to join ${env.SITE_NAME} was approved.`);
  return queueResult('approved', sent ? (retry ? 'retried' : 'sent') : 'failed');
}

async function review(request: Request, env: AppEnv, adminId: number): Promise<Response> {
  const form = await readForm(request);
  const id = Number(form.get('id'));
  const action = form.get('action');
  if (!Number.isSafeInteger(id) || id < 1) throw new InvalidForm();
  if (action === 'retry') return sendApprovedInvitation(env, adminId, id, true);
  if (action === 'approve') {
    if (env.MAIL_PROVIDER !== 'mailgun') return queueResult('pending', 'mail_unavailable');

    const [, approved] = await env.DB.batch([
      env.DB.prepare(`INSERT INTO member_invites(email, inviter_id, request_id)
        SELECT r.email, ?, r.id FROM invite_requests r
        WHERE r.id = ? AND r.status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM users WHERE email = r.email)
          AND EXISTS (${admin})
        ON CONFLICT(email) DO NOTHING`).bind(adminId, id, adminId),
      env.DB.prepare(`UPDATE invite_requests SET status = 'approved', reviewed_at = unixepoch(), reviewed_by = ?
        WHERE id = ? AND status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM users WHERE email = invite_requests.email)
          AND EXISTS (SELECT 1 FROM member_invites WHERE email = invite_requests.email AND revoked_at IS NULL)
          AND EXISTS (${admin})`).bind(adminId, id, adminId),
    ]);
    if (!approved.meta.changes) return queueResult('pending', 'unavailable');
    return sendApprovedInvitation(env, adminId, id, false);
  }

  if (action !== 'decline' && action !== 'reopen') throw new InvalidForm();
  const reopening = action === 'reopen';
  const status = reopening ? 'pending' : 'declined';
  const previous = reopening ? 'declined' : 'pending';
  const reviewedBy = reopening ? null : adminId;
  const changed = await env.DB.prepare(`UPDATE invite_requests SET status = ?,
      reviewed_at = CASE WHEN ? IS NULL THEN NULL ELSE unixepoch() END, reviewed_by = ?
    WHERE id = ? AND status = ? AND EXISTS (${admin})`)
    .bind(status, reviewedBy, reviewedBy, id, previous, adminId).run();
  return queueResult(status, changed.meta.changes ? (reopening ? 'reopened' : 'declined') : 'unavailable');
}

export async function inviteRequests(request: Request, env: AppEnv, url: URL): Promise<Response | undefined> {
  if (url.pathname === publicPath) return publicRequest(request, env, url);
  if (url.pathname !== adminPath) return;
  const member = await currentMember(request, env.DB);
  if (!member) return redirect('/login');
  if (member.role !== 'admin') return page('Forbidden', '<h1>Access denied</h1>', 403);
  if (request.method === 'GET') return queue(env.DB, member.id, url);
  if (request.method === 'POST') return review(request, env, member.id);
  return new Response(null, { status: 405, headers: { Allow: 'GET, POST' } });
}
