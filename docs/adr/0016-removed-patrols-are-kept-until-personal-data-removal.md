# Removed patrols and members are kept, and can be restored

Removing a patrol or a member hides it everywhere but keeps it, with its scores and reports, so that an organiser can restore it. It is **permanently deleted** when the competition's personal data is removed, or earlier if an owner does it on request.

Before, removing deleted at once. One wrong click on competition day could lose a patrol's points, and the only way back was a database backup, which would also undo everybody else's work since then.

- **Organisers remove and restore; only owners delete permanently,** as with the competition's other personal data. A contact can remove a member but has to ask the organiser to restore one.
- **A patrol's number is never reused** in the competition, not even after permanent deletion, since it may be on printed scorecards. The number is all that is kept of a permanently deleted patrol, apart from ids and counts in the logs.
- **A late report is stored on the removed patrol.** A phone without coverage can't know that the patrol is gone, and its report may be the only record. It doesn't count, but does after a restore, by the usual rules ([ADR-0008](0008-scores-are-never-silently-overwritten.md), [ADR-0014](0014-scores-follow-from-stored-reports.md)). The volunteer is told. Refusing it would lose points if the removal was the mistake.
- **No time limit in the first version.** Deleting removed data after a number of days needs background jobs, which the app doesn't have.

## Reading leaves out the removed

Patrols and members are read through database views without the removed ones, and the views have the ordinary names in the code. Reading the removed as well takes a table with another name, which lint allows only in listed files. Whoever forgets the rule then leaves out too much, instead of showing a name that should be hidden.

The member view joins the patrol, and must keep doing so. With `exists` instead, somebody who reads the members while their patrol is being removed doesn't wait for the removal, and still gets them.

Rejected:

- **A condition at each read.** Patrols are read in more than 20 places. One forgotten condition shows a removed child's name, and lint can't tell that it is missing.
- **Row-level security.** It would protect raw SQL too, but needs a second database role and a setting on every pooled connection. That is too much for one rule.

## Consequences

- Names, mostly children's, are **kept longer** than when removing deleted them. Until the automatic removal in [ADR-0011](0011-personal-data-removed-after-90-days.md) is built, they stay until an owner acts. The pages where people remove something, and the privacy page, must say so and how to have it deleted sooner.
- Everything that handles personal data must **include** the removed: the removal itself, the export, and the check for whether any is left. Forgetting that gives no error, so those files may not use the views, and tests must cover it.
- Rows that belong to a patrol, such as scores and conflicts, are not covered by the views when they are read without it. Those reads need the condition, and a test that looks for removed names in what the app shows.
