# New features get a recorded UAT

Every new feature that a user can see gets a UAT script that also records a video, on top of its unit, database and browser tests. The script plays the feature the way people use it, on a production build, with a Swedish caption for each step.

The ordinary tests show that the rules hold. They don't show whether the feature makes sense from start to finish, and nobody can watch them. A recording lets organisers see what is new, and playing the whole feature finds things that tests of single rules miss.

- **In the same pull request.** The script is written with the feature, has been run, and passes. The video is linked from the pull request and shown in [docs/FEATURES.md](../FEATURES.md).
- **It checks what it says.** The script asserts that the screen shows what each caption claims, and fails otherwise.
- **Run on demand,** not for every pull request. It runs at a pace people can follow, so it is slow. It is run when the feature is new, and again when the feature's screens change.
- **Invented data only,** since the videos are public.
- **Not for** bug fixes, refactoring, or changes nobody can see. A feature that changes an existing one updates that script instead of adding another.

The short UAT of the main journeys (`uat.e2e.ts`) is something else, and still runs on every pull request.

The cost is more work for each feature, and videos that become outdated when screens change. Since the scripts don't run by themselves, one can also stop working without anybody noticing until it is needed. We accept that: the ordinary browser tests are what protects the feature from day to day.

Scripts: `apps/web/e2e/demo.e2e.ts`. How to record, cut and upload: [docs/media/README.md](../media/README.md).
