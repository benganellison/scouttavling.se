# Changes in a competition go through one entry

Everything that changes something in a competition goes through one function, `inCompetition`. It is called with who asks and by what right. It opens the transaction, locks the competition, checks that its personal data has not been removed and that the person may make the change, and hands over a handle. Whatever writes takes the handle.

- **One rule for everything.** Organisers' pages, registration, the patrols' own links and phones all save in the same way. Whoever adds something new has one thing to know, and doesn't have to work out which locks the other parts take.
- **The personal-data removal is complete.** "Ta bort personuppgifter" has the competition to itself. A change is either made before it, and is then part of what it removes, or comes after it and is refused with the reason.
- **Who may is decided in the same transaction as the change.** The role, the account and whether the competition is suspended are read under the same locks as the rest, so a page doesn't have to think about it. The page checks them too, to answer at once. Phones and links have no account, and keep their own rules, but registration and the manage link change nothing in a suspended competition.
- **Many can save at the same time.** Everybody takes the same things in the same order, and holds the competition only as firmly as the change needs. What somebody saves and a suspension of their account are taken in the order they came. Phones can report while organisers change the setup or distribute start stations.
- **The compiler checks it.** The change feed, and the functions that save patrols, scores and the rest, ask for the handle, and only the entry can make one. The entry asks for a right, which an id can't stand in for. A lint rule points out writes to the database that don't go through it.

**The exceptions are few and listed,** each with its reason: in the lint rule's list of files, at the line itself, or where the code says that an archived or a suspended competition is allowed. Examples are site admins, who may give an archived competition another owner, the next edition, which is copied from one, and the personal-data export.

The cost is one more query for each change, and three or four when somebody with an account makes it, and that a function which writes can't be called on its own: it needs somebody who holds the competition. We accept that, since it is also what makes the rule easy to follow.

We chose this over a check in each place that saves, which everybody would have to remember, and over database triggers, which are far from the code they affect and can't give a page or a phone its own answer.

How it works: [02 §19](../architecture/02-backend-and-domain.md#19-changes-in-a-competition). What the removal covers: [ADR-0011](0011-personal-data-removed-after-90-days.md). Code: `apps/web/src/lib/server/inCompetition.ts`.
