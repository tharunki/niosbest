# Code audit, 28 December 2026

Work is on branch `speed-round-2`. Restore point before any change: Git tag `audit-start`. No live data was changed. Published as `6eca3d7` on 28 December 2026: the source files are refused, private data asks for sign-in, and all 35 sitemap pages open on the live site.

## 1-2. Files found and inspected
- **151 tracked files**: 71 HTML, 32 server and test modules, 21 browser and test scripts, 4 stylesheets, 5 documents, 2 database migrations and 16 others.
- **146 text files were read.** The other 5 are 4 fonts and 1 image; they were not opened as text.
- **Exception:** the style blocks inside 32 pages were checked by tool (balanced rules, no undefined colours) and by viewing the pages, not read line by line.

## 3. Files changed
31 existing files changed, plus one new test (`qa/audit-regressions.test.mjs`), this report and `HANDOVER.md`. To list them: `git diff --stat audit-start`.

## 4-5. Faults found and corrected
All faults listed in sections 6 to 10 are corrected, except where section 12 says otherwise.

## 6. Security
| Fault | Fix |
|---|---|
| **Server source code could be downloaded** using a malformed address. Staff page layouts opened without sign-in the same way. No records, settings or passwords were exposed by it: data requests still checked sign-in, and `.env` returned 404 | Such addresses are redirected to their plain form, and the service folder is never served |
| Sign-in limits could be avoided by faking an address header | The address Cloudflare supplies is used |
| Response time showed whether an email had an account | Unknown accounts take the same work |
| Private downloads could be kept by shared caches | Marked private, never stored |
| Internal storage paths and staff notes reached students | Removed from responses |
| Enquiries had no limit per visitor; sign-in requests accepted 9 MB | 30 enquiries per 15 minutes; 64 KB |
| A bad cookie, address or token caused a server error | Refused normally |
| Old demonstration pages opened without `.html` in the address | They lead to the current pages |
| Production without a sync setting would have used invented test results | Defaults to manual review |

A search of the whole Git history for common key formats found none. Six matches for "password=" or "secret=" were placeholders.

## 7. Server
- **Students who had not paid could not open the application form or checkout.** The server always showed another page. Fixed and walked through in a browser.
- **A failed email after payment showed the student an error.** The payment result now stands and the failed message is recorded for staff.
- "Needs student action" was treated as paid even when it was not, and a paid application in that state could not return to verification.
- **Teachers could not open the homework they were grading.** Added a protected download.
- A graded answer could be overwritten; a document could be replaced after submission.
- Class notices went to students who do not take that subject.
- An unpaid PDF order kept its old price after a price change.
- BOSSE was missing from the profile boards.

## 8. Pages
- Application form: unsaved choices were lost on each upload and ignored on submit.
- Checkout: after a failed confirmation the button could start a second payment. It now only checks the first one.
- Buyers of important-question books were not returned to checkout after sign-in.
- Pressing Cancel still restricted a class or material.
- The PDF upload page was missing from the admin menu.
- The quick downloads were almost empty files. They are now usable templates; the unverified BOSSE overview was removed.
- The contact form stopped working where browser storage is blocked.
- Phone layout of the admin list and invitation page, one accessibility label, and misleading wording on five pages.

## 9. Database
No live change. The migrations and revision-checked saving were read and are sound. Documentation wrongly said the whole record is encrypted; only the private vault inside it is.

## 10. Speed
No slow code needed changing. Phone Lighthouse on the preview: home 98 (two runs), Resources 100. An earlier home run scored 89 while other tests were running.

## 11. Tests run
| Test | Result |
|---|---|
| Automated test files | 24 of 24 pass |
| New audit test against the old code | Failed, as it should: all 13 groups in its first version |
| Syntax check of every script | Pass |
| Accessibility and layout, 375 and 1190 px | Every public page, and the main pages for unpaid student, active student, teacher and admin |
| Restricted admission details | None found on public pages |
| Application, upload, submit, checkout in a browser | Pass, with sample data and test payment |

There is no build step, linter or type checker in this project.

## 12. Remaining
1. The enrolment, payment-notice and homework fixes were tested with sample accounts, not on the live site.
2. The homepage claims (98% pass rate, 10,000+ students, 5,000+ downloads, 14+ years, "verified" reviews) need the owner's proof or removal.
3. The GitHub repository is public. It contains the source code and two owner email addresses.
4. New sign-ups are off until the Resend sender is verified, and no paid PDF is available on the live site yet.
5. Pages still use inline scripts, which limits how strict the browser security policy can be.
6. All records share one database row. Split it before it passes about 5 MB.
7. Unused files, kept because they are on the owner's keep list: `student-desk`, `admin-dashboard`, `admin-operations`, `admission-intake`, `application-wizard`, `auth`, `checkout`, `teacher-portal` and `admin-staff` (`.html`). Also unused: `admission-planner.js`, `seo-social-card.svg`. Two redirect pages are identical on purpose.

## 13. Not inspected or not tested
- `.env` and the live settings in Render, Supabase, Razorpay, Resend, Zoom and Cloudflare. They hold secrets or need the owner's sign-in.
- Real payments, real emails, live uploads and real staff accounts.
- The Playwright browser tests: read, but not run, because their package is not installed.
- Screen readers, iPhones and Safari.

## 14. Overall health
Good. The serious faults are fixed and published. Make one real enrolment and payment as a check before inviting many students.
