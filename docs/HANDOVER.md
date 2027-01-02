# NIOS Best Education: handover, 28 December 2026

Published: `bf4189a` on `main`, live on niosbest.in since 28 December 2026. Previous version: `95c5d2c` (use it to roll back). Do not go back further than `6eca3d7`: older versions expose the server source code.

`6eca3d7` holds the code audit fixes, see [AUDIT-REPORT.md](AUDIT-REPORT.md). `48179f5` adds the list of PDFs still needed on the Resource PDFs page, "Not ready yet" in the shop, honest webhook results and a 1 MB limit on requests without a file. `8fb274a` adds "Forgot password?" on the sign-in page: a six-digit code by email, for students, teachers and owners. It needs the Resend sender to be ready. `95c5d2c` writes the reason to the Render log when Resend refuses an email. `bf4189a` sends with `RESEND_READINESS_API_KEY` when `RESEND_API_KEY` belongs to a Resend account without the sender domain, which was the case on 28 December. Replace `RESEND_API_KEY` in Render when convenient.

100 PDFs are uploaded (29 previous-year papers, 39 important-question books, 32 study guides). The Supabase storage bucket refuses files between about 6 and 9 MB, although the upload page allows 12 MB. The Class 12 Geography paper on sale is therefore a 5.7 MB copy with recompressed maps; the original is 9.2 MB.

## Admission information policy, 28 December 2026

The public site gives general NIOS information only. It does not show admission dates, NIOS fees, document lists or how-to-apply steps. Those questions go to the enquiry form.

- Withdrawn: `nios-admission-planner` and `nios-admission-document-checklist` forward to `/nios-admission-2026`; `nios-exam-fees-dates` forwards to `/nios-april-vs-october-exams`. The files remain as short stubs.
- Mira gives one fixed answer to these questions (`admissionHelpText` in `counselor.mjs`). Site search shows the same text above its results.
- `/api/admission-cycle` and `/api/batches` give the next exam but no opening, closing or late-fee dates. The server still uses the dates internally.
- Every admission page says we are independent and links to nios.ac.in, so students can check requirements themselves.
- Still shown on purpose: TMA dates, exam months, subject rules, and the academy's own batch and PDF prices.
- Signed-in applicants still see the academy's own upload screen and document list.
- `qa/admission-policy.test.mjs` fails if restricted details return to a public page, the assistant or the public data.

## Round C, 28 December 2026
- New pages: `nios-subjects`, `nios-marks-calculator`, `nios-study-planner`, `nios-tamil-nadu`. Their rules are in `outputs/nios-data.js` and their screens in `outputs/nios-tools.js`. Recheck `nios-data.js` against each new prospectus.
- Eleven guides rewritten. Seven shared the same filler paragraphs and four had almost no facts. All now cite the 2026-27 prospectus.
- Practice tests can have a chapter and a time limit. The clock keeps running if a student leaves. It runs on the student's device, so use it for practice, not for a supervised exam.
- Flat colours replace gradients and blurred shadows on every page. Drawing those was what slowed phones.
- Accessibility: white text on pale purple buttons, wide tables that a keyboard could not scroll, and mismatched link labels are fixed.
- "AI Course Finder" is now "Course finder", because it does not use AI.

| Preview, simulated budget phone | Before | After |
|---|---|---|
| Home | 72 (live) | 97 |
| Home, desktop | 81 (live) | 100 |
| Services | 78 (live) | 99 |
| Class 10 guide | 75 (live) | 100 |
| Contact | 87 (preview) | 100 |
| Subjects, study planner, resource hub | - | 100 |

Accessibility, best practices and SEO scored 100 on every page in this table. One run each, so expect some movement. The Class 10 score was taken shortly before the last heading and label changes.

**Checked:** 22 of 22 test files, 56 scripts, 38 public pages and 17 signed-in pages at 375 px with the axe accessibility checker, no broken links. The project has no build step, linter or type checker, so none was run.

**Run it locally:** in `outputs/portal-service`, run `node server.mjs` with Node 20 or later and `NODE_ENV=development ALLOW_DEMO_ACCOUNTS=true`. The README there lists the other settings and the demo accounts.

## Project Omega checklist
| Area | State |
|---|---|
| Speed, phone layout, visual consistency, accessibility | Done and measured on the preview |
| Admission enquiry journey, search, subject tools | Done |
| Practice tests, spaced revision, study planner | Done. Teachers must write the questions |
| Guides and official facts | Done for NIOS. IGNOU, CBSE and DU SOL guides are still short |
| Technical SEO, structured data, sitemap, internal links | Done. Search Console is yours to set up |
| Tamil Nadu local SEO | Partly. A Tirunelveli branch page needs your real address and phone |
| Owner overview, enquiry inbox, teacher portal | Done. Tested with sample accounts only |
| Email sign-up, live payments, history table | Built. Not proven against the real services |
| AI tutoring, parent portal, Tamil site, virtual labs, native app | Not built. See FEATURES.md for what each needs |

## How the site is built
- One Node server (`outputs/portal-service/server.mjs`), no framework and no installed packages. It serves the pages in `outputs/` and the `/api/*` routes.
- Render runs it, Cloudflare sits in front, and a push to GitHub `main` publishes it.
- All records are one Supabase row (`portal_state`). Each save checks a revision number, so two saves cannot overwrite each other.
- Helpers: `state-store` (records), `resource-store` (paid files), `counselor` (Mira), `admission-cycle` (dates), `academy-tools` (enquiries, overview, search, practice tests), `history-archive` (old activity).
- Keep this single service. Separate services would add cost and failure points without helping at this size. Move students, enquiries and test attempts to their own tables when the main record passes about 5 MB.

## What is new
| For | Change |
|---|---|
| Visitors | Admission enquiry, guide search, facts with official sources, helpful 404 page, corrected exam months |
| Students | Practice tests, revision after 1, 3 and 7 days, upload progress, photo shrinking |
| Teachers | Practice test editor and results, faster loading, grouped class emails |
| Owner | Enquiry inbox with status, notes and follow-up dates; overview from real records; full search on long lists |

## Measured results
Lighthouse, local preview, simulated budget phone unless marked. This test computer draws pages without a graphics chip, and scores moved by up to about 20 points between runs.

| Page | Performance | Accessibility | Best practices | SEO |
|---|---|---|---|---|
| Home | 76 | 100 | 100 | 100 |
| Home, desktop | 94 | 100 | 100 | 100 |
| Contact | 87 | 100 | 100 | 100 |
| Services | 88 | 96, contrast then fixed, not re-measured | 100 | 100 |
| Class 10 guide | 81 | 100 | 100 | 100 |

The home page first measured 55 to 60. The phone performance target of 90 is **not met** on these pages. Largest content appeared within 1.6 seconds and layout shift is 0 on phones.

### Live site after publishing, 28 December 2026
| Page | Performance | Accessibility | Best practices | SEO |
|---|---|---|---|---|
| Home | 72 | 100 | 100 | 100 |
| Home, desktop | 81 | 100 | 100 | 100 |
| Services | 78 | 100 | 100 | 100 |
| Class 10 guide | 75 | 100 | 100 | 100 |

One run each, from the same test computer. Largest content appeared within 1.3 seconds; script and drawing time is what holds the score down. All 34 sitemap pages answered 200. The new student, teacher and admin data routes refused visitors who were not signed in, and private server files returned 404. New account sign-ups were still unavailable on the live site.

## Tests
21 of 21 test files passed. After the final phone-number check, the four files covering that code were run again and passed. All 37 public pages and the main portal pages were checked at 375 px.

**Not tested:** the history table against the real Supabase, the email retry against the real Resend service, live Razorpay payments, real admin and teacher accounts, screen readers, and the optional phone and WhatsApp links.

## Security and privacy
- Fixed: the enquiry form had no sending limit; enquiries now need a real phone number; practice answers stay on the server until marked.
- Already sound: secure session cookies, strict security headers, sign-in throttling, role checks, private file downloads.
- Remaining: the content security policy still allows inline scripts, because the older pages use them.
- Children: India's data protection rules were notified on 14 November 2025 and limit tracking of under-18s, with a narrow exemption for educational institutions. Ask a lawyer whether the academy qualifies before adding analytics, advertising tags or parent accounts.

## What only you can do
1. Run `outputs/portal-service/migrations/002_portal_history.sql` once in Supabase, SQL Editor. Until then old activity stays where it is and nothing breaks.
2. Finish the Resend setup. New sign-ups were still off when last checked (Admin, System health, Verify connections).
3. In Render, add `PUBLIC_PHONE_NUMBER` and `PUBLIC_WHATSAPP_NUMBER`, for example `+919800000000`.
4. Confirm or remove the homepage figures (10,000+ students, 98% pass rate, 14+ years, 5,000+ downloads) and the "Verified by student ID" reviews. They are typed into the page and I found nothing to support them.
5. The public name is NIOS Best Education (decided 28 December 2026). In your hosting settings, check that the sender name in `ADMISSION_EMAIL_FROM` and `EMAIL_VERIFICATION_FROM` matches, and update the name in Razorpay, Resend and Google.

## Publish and roll back
- Publish: push `speed-round-2` to `main`. Render deploys it.
- Roll back: in Render, open the service, choose the deploy for the previous version named at the top of this file, then Rollback. The new record fields are extra, so the old version ignores them.
- Backups: check that your Supabase plan includes daily backups, then restore one into a test project. Recovery is unproven until that is done.

## Upkeep
- Weekly: open Overview and clear overdue follow-ups.
- Each April: check `admission-cycle.mjs`, `nios-data.js` and the guides against the new NIOS prospectus, then run `npm run test:release`.
- After any change: run the tests, check a preview, then publish.

## Paid PDF books (28 December 2026)

- The Resources page sells previous-year papers (33 subjects) and important questions (39 books, English and Tamil medium), as well as TMAs and study material.
- The books are paid products. Never put the PDFs in this repository or in `outputs/`: everything there is public.
- To load them on the live site: sign in as admin, open `/admin-resources`, choose all the PDFs in a folder together, check the matches, and press Upload. The limit is 12 MB per PDF. The subject code in the file name picks the subject.
- Subjects and prices are in `portal-service/resource-store.mjs`; `resource-sections.js` repeats the list for the page. `qa/resource-store.test.mjs` fails if they differ.
- Previous-year papers still without a PDF: Class 10 Hindi and Social Science; Class 12 Hindi and Mathematics.

## Published 28 December 2026

- Live `main` is `2cd2bd2`. To roll back, return to `467c5eb`.
- Checked live: all 35 sitemap pages open, 110 store products listed, unpaid downloads refused. Phone Lighthouse performance: home 96, Resources 97.
- No paid PDFs were uploaded at the time of this check. The owner uploads them at `/admin-resources`.

## Payments (2 January 2027)

The live site was found using a Razorpay test key. The server now refuses every payment request in production while `RAZORPAY_KEY_ID` starts with `rzp_test_`. It opens again by itself once live keys are set in Render and the service restarts. The webhook secret must belong to the live-mode webhook.

Verified on 2 January 2027: a real UPI payment was captured by Razorpay, the webhook recorded it, and the PDF unlocked. Settlement to the bank was not checked. The temporary test PDF (`test-10-payment`) was then removed; its stored file and order record remain and are harmless. 

## Prices, combo and festival names

Normal prices: study guides 689, PYQs 789, important questions 889 rupees. They do not change at festivals. A combo of one subject's three PDFs costs 1,999 all year, against 2,367 bought separately, so "15% off" is a true saving. Keep it true: if a single price drops, the percentage is worked out again by the server. Do not show a crossed-out price that students are never charged.

`outputs/portal-service/festival-offers.mjs` only gives the combo its name. Each name runs for 16 days on Indian time: five days before a festival, the day itself and ten days after. Festivals that overlap share the name. Dates that move are listed to 2030; add 2031 before it starts. Set `FESTIVAL_OFFERS=off` on the server for a plain "Combo Offer". `FESTIVAL_TEST_DATE` works on a private copy only.

A captured combo order opens all three PDFs. A student who already owns one of them cannot buy the combo, because the other two cost less one by one.
