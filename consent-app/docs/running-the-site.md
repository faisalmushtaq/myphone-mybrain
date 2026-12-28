# Running the site: the short guide

For whoever looks after myphonemybrain.com next. Details are in the other
files here; this is what to know first (28 December 2026).

## What it is made of

| Part | Where | Who needs access |
|---|---|---|
| Public pages | This repository, built by GitHub and served by GitHub Pages | GitHub, `faisalmushtaq/myphone-mybrain` |
| Forms, portal and dashboard | `consent-app/`, published with the pages | same |
| Records, files and server functions | Firebase / Google Cloud project `myphone-mybrain`, in London | Google Cloud console, project owner |
| Domain name | `myphonemybrain.com` | **Fill in: registrar, account holder, renewal date** |
| Team email the site sends from | Gmail | **Fill in: who holds the account** |
| Texts | Twilio | **Fill in: who holds the account** |
| MyStory's AI chat | OpenAI | **Fill in: who holds the account** |
| Copy of the data | OneDrive, through one Mac (`docs/firebase.md`) | **Fill in: whose Mac** |

At least two people should be able to get into each. Passwords and keys are in
Google Secret Manager or a password manager, never in this repository, which
is public.

## Changing something

1. Change the file and push to `main`. Words on the pages are in the `.md`
   files, `_includes/` and `_data/`. The forms' questions are in
   `consent-app/src/config/`.
2. GitHub runs the tests, then publishes (about 10 minutes). If a test fails
   nothing is published and the live site stays as it was.
3. A change under `consent-app/firebase/` also deploys the server. When a
   change needs both, let "Deploy Firebase backend" finish first, then run
   "Build and deploy" again from the Actions page.

Study wording (information sheet, consent, questions) needs ethics agreement
first. What differs from the approved documents is in
`docs/content-placeholders.md`; what was decided, and when, in `docs/decisions.md`.

## Undoing a change

`git revert <commit>` and push. This changes pages and code, never the data.

## When something breaks

`docs/monitoring.md`: what is checked, who is told, and what to look at first.

If families cannot use the form, tell the schools' contact so that nobody is
chased for a form they could not fill in.

## The data: how not to lose it

- **Never delete a collection, a bucket or the project.**
- The database is backed up every day, and each backup is kept for 14 weeks. A
  deleted file can be recovered for 7 days. "Are the backups on?" checks this
  every Monday.
- **To restore**, never write over the live database. In Google Cloud:
  Firestore, Backups, Restore, into a **new** database (for example
  `restore-2027-01-05`). Compare, then copy back only what is missing.
- To recover a deleted file: Cloud Storage, the bucket, show soft-deleted
  objects, Restore.
- The first restore should be a practice one. **It has not been done yet.**

## Every few months

- Update the packages: `npm outdated` and `npm audit --omit=dev` in
  `consent-app` and `consent-app/firebase/functions`. Then run every test,
  both studies from start to finish included: `node consent-app/scripts/emulator-e2e.mjs`.
- Look at who has access: the portal's People page, Google Cloud, GitHub.
- Push something, however small, at least every 60 days, or GitHub stops the
  scheduled checks (it emails first).
