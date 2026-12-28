# Knowing when something breaks

Since 28 December 2026. From 20 to 23 November 2026 no new visitor could
start a form, and the team found out from a participant's email. Three things
now stand in the way of that.

## 1. Tests before the website is published

`.github/workflows/tests.yml` runs the website's type check and tests and the
server's tests. `deploy.yml` calls it, and publishes nothing unless they all
pass. It also runs on every pull request. The server has its own run of its
tests before it is deployed (`firebase-deploy.yml`).

## 2. Is the site working? Every 15 minutes

`siteWatch` (`firebase/functions/src/siteWatch.ts`) runs on the project's own
scheduler and does what a new visitor's browser does on the live site
(`siteChecks.ts`): opens the main pages and their scripts, signs in
anonymously (this is what broke in November), and uploads a one-pixel image
as a family and as a lab participant. It then deletes the images and the
sign-in. It also checks that the server's functions answer. It submits
nothing, so it never makes a record. Each check is tried three times, ten
seconds apart, before it counts as failed.

It emails the people who get the daily problems email: when something breaks,
once a day while it stays broken, and when it works again. The last result is
in `health/site`.

To run it by hand: `node consent-app/scripts/live-check.mjs`, or on GitHub,
Actions, "Is the site working?", Run workflow. GitHub also has it on a
schedule, as a second pair of eyes for when the whole Google project is down:
it opens an issue labelled `site-down`, assigned to the repository's owner,
and closes it when all is well (the repository is public, so the issue is
too; it names checks and errors, nothing about anyone). **Do not rely on
that one:** on its first day GitHub did not start it once in three hours, and
it switches schedules off after 60 days without a commit.

What to look at first:

| Check that failed | Look at |
|---|---|
| Anonymous sign-in | Firebase console, Authentication, Settings, User actions: "Enable create (sign-up)" must be ticked. Sign-in method: Anonymous must be on. |
| Uploads | `firebase/storage.rules`, and whether the bucket still exists |
| A function | The last "Deploy Firebase backend" run, then the function's log in Google Cloud. All of them at once: billing. |
| A page | The last "Build and deploy" run, and GitHub's own status page |

## 3. Is the data all right? Every hour

The hourly export checks that every record is complete and every file is
where it should be (`health.ts`). `healthWatch.ts` runs half an hour later and
emails the people who get the daily problems email (set in the portal's
Notebook):

- when a new kind of problem appears;
- when the export and check have not run for three hours;
- once a week while anything remains;
- once when all is well again.

The email has the kinds of problem and how many, never a reference, a
participant ID or a file name. The details are on the dashboard and in
`DATA HEALTH.txt`. What was last said is kept in `health/alert`.
