# Scores follow from stored reports

The server stores what each phone has reported for a patrol and score item, and works out the score and any conflict from those reports. Before, it stored only the score, and noted a disagreement beside it as a pair of "existing" and "new".

The pair was simpler, but it lost information. When two volunteers reported the same points, the second report left no trace, so withdrawing the first also removed a score that was right. A third report opened a second conflict, and a conflict about four score items was four separate decisions. With the reports stored, withdrawing one just means working out the score again.

- **Until somebody decides,** the first report that is still active is the score.
- **After a decision** the score stays as decided. What volunteers do later can only open a new conflict. The score records whether HQ or a station lead decided; decisions from before there were leads count as HQ's.
- **A score without a report behind it** (typed by HQ, or imported) counts as decided by HQ.
- **A phone is a volunteer.** Someone who scans the invite again gets a new identity, and their earlier report belongs to somebody else. Names are typed freely, so matching on them would not be safe.

The cost is one more table on the busiest write path, and reports are personal data: they are deleted when personal data is removed.

The rules are in [ADR-0008](0008-scores-are-never-silently-overwritten.md). Code: `packages/domain/src/reports.ts` and `apps/web/src/lib/server/reports.ts`.
