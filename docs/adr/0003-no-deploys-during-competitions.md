# No deploys while a competition is running

Competitions run at weekends, and a broken release in the middle of one can't be undone for the patrols out on the course. Automatic deploys therefore happen only Monday to Thursday.

- A **normal deploy at a weekend** is fine once someone has checked that no competition is ongoing.
- An **emergency deploy** during a competition needs the go-ahead of the owners of every ongoing competition.
- A competition is ongoing from its first to its last day, unless it is still a draft.

The rule outlives the mechanism. Today a timer on the server pulls new releases ([DEPLOY.md](../dev/DEPLOY.md)); another host may do it differently.

**Not built yet:** the app does not check for ongoing competitions, so a person must do it before a weekend deploy.
