# NoCoNews

A text-first community news aggregator running on Cloudflare Workers and D1. See [the technical specification](TECHNICAL_SPEC.md) for the intended release scope.

## Local development

```sh
npm ci
npm run check
npm run db:local
npm run dev
```

The npm commands use `wrangler.local.jsonc` and a local D1 database. Public pages load on an empty database. Wrangler simulates email in local mode.

## Deploy NoCoNews

Workers Builds runs `npx wrangler deploy` from the repository root. The deployment config in `wrangler.jsonc` targets the `noconews` Worker and binds the existing `noconews-staging` D1 database.

Set runtime variables on the Cloudflare Worker. `keep_vars` preserves them on deploy. Set `PUBLIC_ORIGIN` to the site's exact HTTPS origin, `SITE_NAME` to the community's display name, `LOGIN_RECIPIENTS` to the comma-separated list of approved addresses, and `ADMIN_EMAIL` to the initial administrator's address. Set `TURNSTILE_SITE_KEY` to the public key for a widget authorized on that hostname, and store `TURNSTILE_SECRET` as a Worker secret using `npx wrangler secret put TURNSTILE_SECRET`.

Run the type check and validate the deployment bundle locally. Apply pending D1 migrations before deploying code that requires them.

```sh
npm run check
npx wrangler deploy --dry-run
npx wrangler d1 migrations apply DB --remote
```

## Staging acceptance

- Open the public feed and search while signed out.
- Sign in with the verified admin address, choose a username, and publish community guidelines. Confirm that the same email link cannot be reused.
- Sign in as a second verified tester. Submit a story, reply, upvote the other member's content, and undo the vote.
- Report a story as the tester, then hide and restore it from the admin queue. Check that the public discussion and search follow its visibility.
- Wait for the next scheduled ranking refresh and verify the Top feed. Check that unlisted addresses receive the generic response without sending email.

## Use Mailgun for sign-in email

Workers and D1 still run on Cloudflare. With Mailgun enabled, the Worker sends sign-in emails through Mailgun.

1. Verify a custom sending domain in Mailgun. Mailgun sandbox domains require authorized recipients.
2. In the Worker settings, set `MAIL_PROVIDER` to `mailgun`, `MAILGUN_DOMAIN` to the verified Mailgun domain, `MAILGUN_REGION` to `us` or `eu`, and `MAIL_FROM` to the Mailgun sender address.
3. Store a Mailgun domain sending key using `npx wrangler secret put MAILGUN_API_KEY`.
4. With Mailgun, active members who have chosen a username can invite up to five addresses per rolling 24 hours from Account. The site emails the recipient a link to the sign-in page, where they can request their own account setup link. Invited addresses need no Cloudflare verification. Turnstile and sign-in rate limits still apply.
5. Redeploy and request a sign-in link. Confirm inbox delivery before changing production.
