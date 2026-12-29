# Scores are never silently overwritten; HQ decides conflicts

When two volunteers' reports for the same patrol and score item differ, the first stays and the second becomes a conflict for a person to decide. Reports from a phone that has lost its permission are kept in quarantine in the same way, because they may be the only record. "Last write wins" would be simpler, but a wrong result nobody notices is worse than a queue at HQ.

A conflict does not only mean that the points are wrong. Often one of the reports was made for the **wrong patrol**, and then another patrol is missing its score.

**Different volunteers**

- **HQ decides** which report counts. No volunteer can replace another volunteer's score.
- **Both volunteers are told** as soon as their phones have a connection, and asked to check that they reported the right patrol. They see when each report was made, which helps them work out which patrol was really there.
- **Either of them can withdraw their own report.** The other report then counts and the conflict is closed, without HQ.

**The same volunteer, on the same phone**

- They can change their own report, and it is not a conflict.
- They are told first that they have already reported this patrol, with the earlier score and its time, because either the earlier or the new report may belong to another patrol.

Two identical reports are not a conflict. Every change to a score is kept in its history.

**Not fully built** (as of 2026-12-29):

- The first volunteer is not told about the conflict. The second sees it only in the phone's log, where "Skicka min igen" replaces the first score without HQ.
- A volunteer whose phone has already received another volunteer's score can change it directly, with no conflict.
- Withdrawing the first report leaves the conflict open and the patrol without a score until HQ acts.
- The notice about an earlier report is shown, but does not say that the earlier one may be for the wrong patrol.

Details: [architecture 02 §4](../architecture/02-backend-and-domain.md).
