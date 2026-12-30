# Scores are never silently overwritten; the station lead or HQ decides conflicts

When volunteers' reports for the same patrol at the same station differ, the first stays and the difference becomes a conflict for a person to decide. Reports from a phone that has lost its permission are kept in quarantine in the same way, because they may be the only record. "Last write wins" would be simpler, but a wrong result nobody notices is worse than a queue at HQ.

A conflict does not only mean that the points are wrong. Often one of the reports was made for the **wrong patrol**, and then another patrol is missing its score.

**Different volunteers**

- **The station lead or HQ decides** which report counts. No other volunteer can replace another volunteer's score.
- **Both volunteers are told** as soon as their phones have a connection, and asked to check that they reported the right patrol. They see when each report was made, which helps them work out which patrol was really there.
- **Either of them can withdraw their own report.** The other report then counts and the conflict is closed, with no decision needed.

**The station lead**

- A volunteer with more rights at their own station, still without an account. The people at the station know best what happened there, and HQ should not be flooded with conflicts they can settle themselves.
- They may decide a conflict that involves their own report. The history shows who decided, and that it was as station lead.
- They can also correct or remove any score at the station. **What HQ has decided only HQ can change**, and a conflict with any such score in it is HQ's as a whole. Otherwise a lead could undo HQ's decision without HQ noticing.
- They decide with a connection or not at all. A decision that waited in a phone could be about reports that have changed since.
- HQ sees every conflict from the start and can decide it at any time, but is alarmed only when one has been open for 15 minutes, or at once when no lead can decide it: it is HQ's, or no lead's phone has been in contact for 15 minutes.
- HQ, owners and organisers give and remove the role. It counts on the server at once.
- Quarantined reports are decided by HQ only, since they come from phones that have lost their permission.

**What is decided**

- There is **one conflict per patrol and station**, with every differing report in it, since a wrong patrol is wrong for the whole station. Reports about different score items do not differ; both count.
- The decider picks **one report**. If it lacks a score item that somebody else reported, they are asked whether that score should stay. It may be right, above all when the reports agree on other items.
- If everyone withdraws, the patrol has no score there.
- A decision applies only to what the decider saw. If a report has changed meanwhile, they are asked to look again. The same goes for a score corrected from an old page, and a lead who corrects a score must have seen the reports in an open conflict about it.

**After a decision**

- Correcting or removing a score by hand is a decision, and closes the conflict about it.
- Volunteers can no longer change the score. A later differing report, or withdrawing the chosen one, becomes a new conflict while the score stays. A lead or HQ decides it if a lead made the earlier decision, and only HQ if HQ did.
- HQ can change what a lead has decided, and it is HQ's from then on, also when HQ keeps the same points. When HQ decides a conflict, that goes for what leads have typed at the station too.
- Withdrawing a report that was not chosen changes nothing, but HQ sees it among the latest reports.

**The same volunteer, on the same phone**

- They can change their own report, and it is not a conflict.
- They are told first that they have already reported this patrol, with the earlier score and its time, because either the earlier or the new report may belong to another patrol.

Two identical reports are not a conflict. Every change to a score is kept in its history.

How it is stored: [ADR-0014](0014-scores-follow-from-stored-reports.md). Details: [architecture 02 §4](../architecture/02-backend-and-domain.md).
