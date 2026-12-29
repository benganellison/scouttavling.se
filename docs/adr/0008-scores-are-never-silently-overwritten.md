# Scores are never silently overwritten; HQ decides conflicts

When two reports for the same patrol and score item differ, the first stays and the second becomes a conflict for a person to decide. Reports from a phone that has lost its permission are kept in quarantine in the same way, because they may be the only record. "Last write wins" would be simpler, but a wrong result nobody notices is worse than a queue at HQ.

- **HQ decides**, not the volunteers.
- The **second volunteer is told at once** that the patrol already has a score there and that competition management will decide. They can withdraw their own report or add a comment.
- Two identical reports are not a conflict, and neither is a volunteer correcting their own report.
- Every change to a score is kept in its history.

**Not fully built:** the second volunteer only sees the conflict in the phone's log, where "Skicka min igen" lets them settle it without HQ.

Details: [architecture 02 §4](../architecture/02-backend-and-domain.md).
