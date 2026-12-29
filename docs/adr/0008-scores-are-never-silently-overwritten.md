# Scores are never silently overwritten; the station lead or HQ decides conflicts

When volunteers' reports for the same patrol at the same station differ, the first stays and the difference becomes a conflict for a person to decide. Reports from a phone that has lost its permission are kept in quarantine in the same way, because they may be the only record. "Last write wins" would be simpler, but a wrong result nobody notices is worse than a queue at HQ.

A conflict does not only mean that the points are wrong. Often one of the reports was made for the **wrong patrol**, and then another patrol is missing its score.

**Different volunteers**

- **The station lead or HQ decides** which report counts. No other volunteer can replace another volunteer's score.
- **Both volunteers are told** as soon as their phones have a connection, and asked to check that they reported the right patrol. They see when each report was made, which helps them work out which patrol was really there.
- **Either of them can withdraw their own report.** The other report then counts and the conflict is closed, with no decision needed.

**The station lead**

- A volunteer with more rights at their own station, still without an account. The people at the station know best what happened there, and HQ should not be flooded with conflicts they can settle themselves.
- They may decide a conflict that involves their own report. The history shows who decided.
- HQ sees every conflict but is alerted only when one stays open, or at once if the station has no lead.
- Quarantined reports are decided by HQ only, since they come from phones that have lost their permission.

**What is decided**

- There is **one conflict per patrol and station**, with every differing report in it, since a wrong patrol is wrong for the whole station. Reports about different score items do not differ; both count.
- The decider picks **one report**. If it lacks a score item that somebody else reported, they are asked whether that score should stay. It may be right, above all when the reports agree on other items.
- If everyone withdraws, the patrol has no score there.
- A decision applies only to what the decider saw. If a report has changed meanwhile, they are asked to look again. The same goes for a score HQ corrects from an old page.

**After a decision**

- HQ correcting a score by hand is a decision, and closes the conflict about it.
- After HQ has decided, only HQ can change the score. A volunteer's later report, or withdrawing the chosen one, becomes a conflict for HQ while the score stays.
- Withdrawing a report that was not chosen changes nothing, but HQ sees it among the latest reports.

**The same volunteer, on the same phone**

- They can change their own report, and it is not a conflict.
- They are told first that they have already reported this patrol, with the earlier score and its time, because either the earlier or the new report may belong to another patrol.

Two identical reports are not a conflict. Every change to a score is kept in its history.

**Not fully built** (as of 2026-12-29):

- There is no station lead; only HQ can decide (#23).
- The first volunteer is not told about the conflict. The second sees it only in the phone's log (#14).
- The notice about an earlier report is shown, but does not say that the earlier one may be for the wrong patrol (#14).

How it is stored: [ADR-0014](0014-scores-follow-from-stored-reports.md). Details: [architecture 02 §4](../architecture/02-backend-and-domain.md).
