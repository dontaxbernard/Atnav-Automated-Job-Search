# How the Atnav site works

A one-box job search plus a Breakdown email (daily, weekly or monthly) for people looking for their next role.
Visitors type the role they want in plain words ("remote sales
manager, or hybrid in San Francisco"); the worker turns that into a function, specialty, level,
places and pay floor, and shows every open role that fits. They can sign up to get the 10 best new roles for
that search every morning, every Monday or on the first Monday of the month. Visitors never see the full board or its filters. It runs on one
Cloudflare Worker:

- `public/` the search page (`index.html`, `app.js`), `match.js` (a JavaScript copy of
  `hunt/cohort.py` tagging and matching plus the plain-language `parse`; a test checks that both
  agree on every role) and `config.json`.
- `public/admin/` the full board with filters, for us only: the worker asks for `ADMIN_PASSWORD`
  (any user name) before serving it or `/api/roles`.
- `data/roles.json` the last sweep's roles, for tests and the preview (not served).
- `src/worker.js` the API and the refresh job. Routes: `/api/search?q=` (ranked: fresh roles
  first, then fit and background edge), `/api/ticker` (the moving strip of newest roles, links to each
  posting), `/api/stats` (roles, companies, hires), `/api/subscribe` (with optional years,
  sponsorship, contract or full-time, company stage), `/confirm`, `/often?f=` (switch between daily, weekly and monthly),
  `/fb` (one-tap "more like this" or "not for me" from an email), `/hired` (tell us you got a job:
  counts a hire, then removes the subscriber), `/unsubscribe`, `/api/visit` (first-visit check for
  the page tour), and admin `/api/roles` and `/api/visitors` (new visitors per day, tour taken or skipped).
- `schema.sql` the D1 tables; `seed.sql` the roles from the last sweep.

Sign-up is double opt-in: a confirm email first (the first Breakdown goes out when they tap Confirm), then one
Breakdown as often as they chose (daily, Mondays, or the first Monday of the month) with the 10 best roles new since the last one, each with a short brief from the posting, the pay (from the board, or read from the posting), and the likely hiring manager and recruiter, or the best still open
when nothing new fits. Daily subscribers get no email on a weekday with nothing new; on Mondays they get the best still open. Every email has an
unsubscribe link and a one-click List-Unsubscribe header.

Email goes out through Cloudflare Email Service (the `EMAIL` binding in `wrangler.toml`): on Workers
Paid the first 3,000 emails a month are included, then $0.35 per 1,000. With 20% daily, 70% weekly
and 10% monthly subscribers that is about 9 emails per subscriber a month: 300 subscribers fit in
the included 3,000, 1,000 cost about $2 a month and 5,000 about $15. Cloudflare drops addresses that bounced or complained (its suppression list). Resend still
works as a fallback when only `RESEND_API_KEY` is set. With neither, the worker logs emails instead.

## Refresh the exported data

```
# public/config.json, data/roles.json, src/boards.json and seed.sql are exported from a separate board-sweep
# tool and committed here as data. public/contacts.json (named hiring contacts) is left empty in this public copy.
npm test
```

## Searches, referrals and posting dates

- Every Breakdown links to `/manage`, where a subscriber edits the words of a search, clears one to
  drop it, or adds another (up to 3; their roles are combined, each role once). Signing up again with
  an address that's already confirmed emails that page's link with the new search filled in, so
  nobody can change someone else's Breakdown.
- People who've landed somewhere can offer referrals from `/manage` or the "I got a job" page:
  company (from the boards list), LinkedIn profile and a consent box. Up to 3 show on that company's
  roles and in Breakdowns as "Former teammate here, happy to refer". Each gets an email with a link
  to leave; unsubscribing removes them too. We see the list at `/api/referrers` (ADMIN_PASSWORD;
  POST `?remove=id`). After deploying this, run `schema.sql` once more to add the `referrers` table.
- "Just posted" and "new since your last Breakdown" go by the job board's own posting date (Ashby
  `publishedAt`, Greenhouse `first_published`, Lever `createdAt`) when it gives one.

## Security, GRC and identity

About 90 of the boards are security, GRC, identity, privacy and fraud companies; each has an `edge`
in `config/cohort_boards.yaml` ("cloud security", "compliance automation" and so on), and so does any
role whose title is about security or compliance. The badge says why, in three groups (`edgeBadge` in
`match.js`): "Same field" (compliance and GRC companies, ranked highest), "Values your background" (a
security or compliance role at a company outside that world) and "Same buyer" (security, identity,
privacy and fraud companies, shown as a plain tag and lifted least).
A search that uses a security word ("security sales", "GRC", "cybersecurity", "identity", "privacy")
keeps only those roles; the word alone ("cybersecurity") shows every function at those companies.

## Who to reach out to

Every role on the page and in the emails ends with "Reach out after you apply:" and two people: the
likely hiring manager (a head, VP or director of the team that is hiring) and a recruiter at the company.
Named people come from Clay and live in `data/cohort_contacts.jsonl` (one row per company and team;
team `recruiting` is the recruiter). `site-export` turns them into `public/contacts.json`, which the
worker bundles. Only `https://www.linkedin.com/in/` links are used. Where nobody is known, the link is
a LinkedIn people search for that company and team instead.

Weekly refresh: for each company with open roles (its `domain` is in `config/cohort_boards.yaml`), run
a Clay people search in groups of 10 domains, current employees in the United States, `limit 1 by
clay_company_id`, one search per team with titles like VP / Head / Director of that team, plus one for
recruiters. Replace the rows in `data/cohort_contacts.jsonl` (set `found_at`), run `site-export`, test,
and open a PR. About 40 searches a week cover 70 companies.

## Set up

1. Create a Cloudflare account. Buy the domain in Cloudflare (Domain Registration), or point an
   existing one at Cloudflare.
2. `cd site && npm install && npx wrangler login`
3. `npx wrangler d1 create atnav` and paste the `database_id` it prints into `wrangler.toml`.
4. `npx wrangler d1 execute atnav --remote --file=schema.sql`
   then `npx wrangler d1 execute atnav --remote --file=seed.sql`
5. In the Cloudflare dashboard: Compute > Email Service > Email Sending > Onboard Domain, and pick the
   domain. Cloudflare adds the sending DNS records itself (SPF, DKIM, DMARC on cf-bounce.<domain>).
   New accounts start with a small daily sending limit that rises with good sending; ask for more
   under Settings > Limits if the Monday send hits it (the rest go out on the next round).
6. `npx wrangler secret put ADMIN_PASSWORD` for the admin board at `/admin/`, and
   `npx wrangler secret put VISITOR_SALT` (any long random text) for the visitor count.
7. In `wrangler.toml` set `SITE_URL` (https://your-domain), `FROM_EMAIL`
   (for example `Jobs <jobs@your-domain>`) and `REPLY_TO`.
8. `npm run deploy`, then add the domain under the worker's Settings > Domains & Routes.
9. Upgrade to Workers Paid ($5 a month). It is needed, not optional: Email Sending only reaches
   addresses you verified yourself on the free plan, one board refresh used about 200 ms of CPU, and building 300+ Breakdowns takes
   about 0.3 seconds of CPU (see `test/stress.test.mjs`), and the free plan allows 10 milliseconds.
10. Only if you use Resend instead: add a webhook to `https://your-domain/api/resend-webhook` for
    `email.bounced` and `email.complained`, then `npx wrangler secret put RESEND_WEBHOOK_SECRET`.
11. In `public/index.html`, change `og:image` to the full address (`https://your-domain/og.png`) so
    link previews show the picture everywhere.

The cron (`*/5 * * * *`) runs every 5 minutes and reads the next batch of boards (Ashby,
Greenhouse, Lever), so every board is read about once an hour: new roles are saved, ones taken down
are closed, and the ticker and search show them within the hour. The batch is boards / 12, at
least 10 and at most 40. The first full round that finishes after 5 AM Pacific sends the day's
Breakdowns (5 AM PST is 13:00 UTC, 5 AM PDT 12:00 UTC). If a big board hits the free plan's CPU limit, Workers Paid ($5 a month) lifts
it.

Posting details come from the posting text where the company states them: visa sponsorship
("will not sponsor"), years asked ("5+ years of experience") and contract or full-time. Company
stage filters only companies whose `stage` is set in `config/cohort_boards.yaml` from a cited
funding source.

## Safety and load

- Breakdowns are built and sent 100 at a time (memory stays flat), at most 1,000 per run; the rest go
  on the next round. Each email is marked sent only once the mail service accepts it. A send that
  hangs gives up after 5 seconds; three rate-limited emails in a row pause sending until the next round.
- Only one run sends at a time (a `send_lock` lease in `state`, taken over after 20 minutes), and the
  refresh cursor is saved before sending, so overlapping cron runs never email anyone twice.
- A missed Monday (mail service down) goes out the next day, not a week or a month later. A first
  Breakdown that fails at confirm goes out with the next morning's run.
- Links in emails (`/confirm`, `/often`, `/fb`, `/hired`, `/unsubscribe`) only show a page with a
  button when opened; only the button's POST changes anything, so work mail scanners that open every
  link can't confirm, switch or hide anything.
- At most 5 sign-ups an hour from one IP address (salted hash; an IPv6 /64 counts as one), written
  before counting so a burst can't slip under the limit; one confirmation per email a minute and one
  "add a search" email per address an hour. Every sign-up answers `{ok:true}` the same way, so the
  form can't be used to check who is subscribed.
- A referral offer covers one company per person. Personal pages send `cache-control: no-store` and
  `referrer-policy: no-referrer`. Request bodies over 64 KB are refused; boards over 20 MB are skipped.
- Each worker instance keeps one copy of the open roles for a minute, so a busy search spike reads
  the table once instead of once per request.
  Unconfirmed sign-ups are deleted after a week.
- Searches are cached at the edge for 5 minutes. Unknown pages show `public/404.html`.
- `test/audit.test.mjs`: the Dec 18 crash-test fixes above.
- `test/stress.test.mjs`: 3,000 roles and 600 subscribers, a Resend outage, rate limiting, 300+ odd
  or hostile searches, markup in job titles, sign-up flooding and bounce webhooks.

## First-visit tour

`public/tour.js` offers new visitors a five-step tour: role, level, place, Find roles (which runs
the example search), then the Monday email sign-up, with Skip on every step. It shows once per visitor: the worker keeps a salted SHA-256
of the IP address (never the address itself) in `visitors`, and the browser keeps a localStorage
flag, so people who share an IP address are still told apart by browser. Rows are deleted after
180 days without a visit. The admin board shows new visitors today; hover for the 30-day tour count.

## Fortune cookie

Below the search, "Read your fortune" cracks a cookie and shows a fortune on a paper slip.
- Fortunes: one million, built from `public/fortune/fortunes.json`: 100 openings (`open`), 100 nudges (`nudge`) and 100 lucky lines (`lucky`). Fortune n is open[n/10000] + nudge[n/100 % 100], with lucky[n % 100] and its number in small type under it. Every opening must read well with every nudge, so keep each one a whole short sentence that stands alone. Nothing that promises a job or an offer. Deploy with `npm run deploy`.
- Cookie images: `public/fortune/cookie-whole.webp`, `cookie-L.webp`, `cookie-R.webp`, rendered from "Fortune Cookie" by KineticPutty on Sketchfab (CC BY 4.0) and split along its crease. The license needs the credit line at the bottom of the page: keep it.
- People who turn off motion on their device get the fortune without the animation.

## Daily, weekly or monthly Breakdowns, briefs, and all of California and New York

- Each subscriber picks how often: every morning, every Monday (the default, and what earlier subscribers keep), or the first Monday of the month. The email footer and the unsubscribe page offer the other choices.
- Every Breakdown lists 10 roles. Each has a one- or two-sentence brief taken from the posting (`summary` column), why it fits, the pay, the place, and the likely hiring manager and recruiter.
- Places: Remote (US), the SF Bay Area and Silicon Valley, Los Angeles, San Diego, the rest of California, and all of New York State. Typing "California" searches the whole state.
- Before deploying this version, add the `summary` and `found_at` columns once, in this order:
  `npx wrangler d1 execute atnav --remote --file=migrations/0001-role-summary.sql`
  `npx wrangler d1 execute atnav --remote --file=migrations/0002-role-found-at.sql`

## In this together: Pass it on, I landed, Wear a smile

- **Pass it on:** each role on the page has "Not for me? Pass it on". One tap (no typing, no names) sends it to subscribers whose search it fits: it shows at the top of their next regular Breakdown under "Passed on to you". No extra emails. One visitor counts once a role, up to 30 an hour (`passes` table, salted IP hash only). The page shows "Passed on by N people" on a role.
- **I landed:** the "In this together" section has an "I landed a role" button: an optional first name, counted once a month per visitor. The page shows "N people landed a role this month" only from 5 on, and never a made-up number. First names show only after approval on the admin page ("Names for the landed count"). The email's "I got a job" link also adds to the month's count, without a name.
- **Wear a smile:** `/smile/` has a LinkedIn banner, a plain smiley profile picture and a tool that puts the green ring and smiley on your own photo, in the browser only. Pictures live in `public/brand/`; `brand/share-card.png` is the link preview (og:image).
- **Pass the smile:** the share button opens the phone's share sheet, or on a computer a menu: copy a message, email a friend, copy the link. There is no button to post to a feed.
- Before deploying this version, add the two tables once:
  `npx wrangler d1 execute atnav --remote --file=migrations/0003-community.sql`
