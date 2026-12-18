# Atnav - Automated Job Search

**Find your next role in tech, for free.** Live at [atnav.org](https://atnav.org).

Type the role you want in plain words, like "remote sales manager" or "product designer in NYC". Atnav shows every matching open role at about 270 B2B SaaS startups, more than 8,000 roles in all, read from the companies' own job boards about once an hour. No account needed.

## What it does

- **Plain-language search.** One box reads the role, level, place and minimum pay, then shows the closest and newest matches first. It covers every function (engineering, product, design, sales, customer success, marketing, IT, people, finance, operations) across US remote, California and New York, with extra depth in security, GRC and compliance.
- **Who to contact.** Each role points to the likely hiring manager and a recruiter, or a LinkedIn search when nobody is known.
- **Breakdowns by email.** The 10 best new roles for your search, daily, weekly or monthly. Each has a short brief, the pay when it's listed, and why it fits. Every email has one-click unsubscribe.
- **Pass it on and I landed.** "Pass it on" sends a role that isn't right for you to people searching for that kind of work. "I landed a role" adds to a quiet monthly count. "Wear a smile" offers a LinkedIn banner and a photo ring, made right in your browser.
- **A little fun.** Dotty the smiley winks, blinks and sticks out a tongue, and a fortune cookie holds a million fortunes.

## How it's built

- **Site and API:** one Cloudflare Worker, plain HTML, CSS and JavaScript, no framework (`src/worker.js`, `public/`)
- **Database:** Cloudflare D1 (`schema.sql`, `migrations/`)
- **Email:** Cloudflare Email Service, double opt-in
- **Job data:** public Ashby, Greenhouse and Lever job boards, refreshed by a cron trigger
- **Tests:** `npm test` (Node's built-in test runner with a SQLite stand-in for D1)

How each part works, and how to set up your own copy: [docs/SITE.md](docs/SITE.md).

## Privacy

Atnav never applies for anyone or shares their details. Visitors are counted by a salted hash of their IP address, never the address itself, and photos for the photo ring never leave the browser.

## License

MIT. The hero lettering uses Fraunces and the page uses Overpass, both under the SIL Open Font License (`public/fonts/OFL.txt`). The fortune cookie is "Fortune Cookie" by KineticPutty (CC BY 4.0).
