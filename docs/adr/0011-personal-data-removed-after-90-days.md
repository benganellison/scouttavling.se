# Personal data is removed automatically after 90 days

Personal data is removed **90 days after a competition is closed**, or 13 months after the event if nobody closes it. The owner is reminded first and may remove it earlier, but can't postpone it. Results stay the same.

This includes patrols and members that were removed earlier, which are kept until then ([ADR-0016](0016-removed-patrols-are-kept-until-personal-data-removal.md)).

Relying on owners to remember is not enough when the data is about children. This replaces the decision of 2026-10-27 to keep removal manual.

**Not built yet.** Today only an owner, or a site admin on their behalf, removes the data by hand, after a reminder on the competition's overview. The automatic removal needs background jobs, and the reminder needs email. The app has neither, and both were left out of v0.1 only to limit its scope. All three must be in place before `1.0.0`, the first real competition.

Copies in backups disappear only as the backups expire, up to about 8 weeks later ([architecture 05 §4](../architecture/05-series-and-archive.md)).
