# Doodle Weekend

Live online art & craft classes for kids aged 6–10 — every weekend on Microsoft Teams.

**Live site:** https://doodleweekend.com

## Pages

- `index.html` — home page: projects, teacher, live session, parent reviews, FAQ, fees/refunds/privacy, registration form
- `gallery.html` — Doodle Gallery with category filters and a click-to-enlarge viewer

## Tech

Static HTML, CSS and vanilla JavaScript — no build step and no dependencies.
Images use WebP with JPG/PNG fallbacks. Registration requests are delivered by email through a form relay, with an email-app fallback.

## Deployment (Cloudflare Pages)

- Production branch: `main`
- Framework preset: None
- Build command: *(leave empty)*
- Build output directory: `/`
- Auto-deploy from GitHub reconnected on Dec 18, 2026 (repo access confirmed, reconnected again).

## Site files

- `sitemap.xml`, `robots.txt` — search engine files
- `og-image.jpg`, `og-gallery.jpg` — social share images (1200×630)
- `logo.png` — logo and Apple touch icon
- `shape-tiger-activity-sheet.pdf` — free printable activity sheet
- `tracking.js` — optional Google Analytics 4 + Meta Pixel snippets (inactive until IDs are added)
- `art-*.webp` / `art-*.jpg` — project and gallery artwork
- `teacher-*.webp` / `teacher-*.jpg` — teacher photos
- `teams-session.webp` / `teams-session.png` — Microsoft Teams session image

## Contact

Doodleweekend@gmail.com

© 2026 Doodle Weekend
