# scouttavling.se

The language of scout patrol competitions: setting them up, running them in the forest and publishing the results. Code and docs use the English term; the UI uses the Swedish word in parentheses.

## Language

### Competitions

**Competition** (*tävling*):
One event with its own dates, classes, stations, patrols and results. It lasts one or several days.
_Avoid_: Event, contest

**Series** (*serie*):
A competition that comes back, such as GökOpen. It owns the shared look and the public archive.

**Edition** (*upplaga*):
A competition that belongs to a series, usually one per year.
_Avoid_: Year, instance

**One-off** (*fristående tävling*):
A competition that belongs to no series.

**Day** (*dag*):
One date of a competition, with its own stations.

**Class** (*klass*):
The category a patrol competes in. Patrols are only ranked against others in their class.
_Avoid_: Track (legacy name in the code), category

**Draft** (*utkast*), **Live**, **Closed** (*avslutad*):
The three states of a competition: being prepared, open to the public, and finished with final results.

### People and roles

**Kår**:
A local scout group. It can own competitions, and is where patrols come from. The Swedish word is used in English text too.
_Avoid_: Troop (legacy name in the code; in Scoutnet a troop is an *avdelning*, a section of a kår), group

**Owning organisation** (*arrangerande organisation*):
The organisation a competition or series belongs to, shown as its arranger and responsible for the participants' personal data. It is a kår or district in Scoutnet, or an organisation outside it that a site admin has added.
_Avoid_: Owner (that is a person), organiser (also a person)

**Stopped organisation** (*stoppad organisation*):
An organisation outside Scoutnet that can't be chosen as owning organisation until a site admin opens it again. It keeps what it owns.
_Avoid_: Suspended (that is a competition or a person, *avstängd*), closed (that is a competition)

**Owner** (*ägare*):
A person with full rights to a competition or series, including removing personal data. There is always at least one.
_Avoid_: Tävlingsledare

**Organiser** (*arrangör*):
A person who may set up and run a competition but not change its owners or its owning organisation, or remove personal data.

**Representative** (*företrädare*):
A person who may choose an organisation outside Scoutnet as owning organisation, and decides with the others who else may. All have the same rights. Known by member number, also before they have logged in. It gives no role in the organisation's competitions.
_Avoid_: Owner, organiser, contact

**Competition management** (*tävlingsledningen*):
The people running the competition on the day; who volunteers call.
_Avoid_: HQ (that is the place, not the people)

**HQ** (*ledningscentralen*):
Where a running competition is monitored. It can decide any conflict, and is alarmed about those the stations have not settled.

**Volunteer** (*funktionär*):
A person who reports from a station or the start & finish desk. Needs no account.
_Avoid_: Official, judge

**Station lead** (*kontrollansvarig*):
A volunteer who may also decide conflicts and correct others' scores at their own station, except what HQ has decided. The role belongs to their phone. A station can have several.
_Avoid_: Station contact (a name and phone number, with no rights)

**Start & finish desk** (*start & mål*):
The volunteers who mark patrols as started and finished. They do not give points.

**Site admin** (*plattformsadmin*):
A person who operates the platform itself, across all competitions.
_Avoid_: Platform admin, superuser

### Patrols

**Patrol** (*patrull*):
A team of scouts competing together under one number.
_Avoid_: Team, group

**Member** (*medlem*):
A scout in a patrol.
_Avoid_: Participant

**Patrol leader** (*patrulledare*):
The scout who leads the patrol. Always one of its members, and at most one per patrol.
_Avoid_: Contact

**Contact** (*kontaktperson*):
The person the organisers reach about a patrol. Either the patrol leader (*samma som patrulledare*), whose name is then the contact's name, or someone outside the patrol, often an adult.
_Avoid_: Patrol leader, unless they are the same person

**Patrol pass** (*patrullpass*):
The patrol's QR code, scanned at stations and at the start & finish desk.

**Manage link**:
The private link with which a contact changes their patrol's registration.

**Follow link** (*följ patrullen*):
The link with which leaders and parents follow one patrol's progress.

**Removed** (*borttagen*):
A patrol or member that has been taken away, such as a duplicate, a test or a scout who is not coming. It is hidden everywhere and does not count, but is kept and can be restored (*återställ*).
_Avoid_: Deleted; withdrawn (a withdrawn patrol is still in the lists)

**Permanently deleted** (*raderad permanent*):
A removed patrol or member that is gone for good and can't be restored. Personal-data removal does this to all that are removed, and an owner can do it to one at a time.
_Avoid_: Removed

### Patrol status

**Registered** (*anmäld*):
Signed up and not yet started.

**On the course** (*på banan*):
Started and not yet in camp or finished.
_Avoid_: Active

**In camp** (*i läger*):
Done for the day in a competition that continues on a later day.

**Finished** (*i mål*):
Completed the last day.

**Withdrawn** (*återbud*):
Never started, whether it cancelled ahead or did not show up. It is not in the results.
_Avoid_: Resigned, did not finish

**Did not finish** (*bröt*):
Started but gave up. Listed last in its class with its points and no place.
_Avoid_: Resigned, withdrawn

### Stations

**Station** (*kontroll*):
A place a patrol visits, on one day, with one or more score items.
_Avoid_: Control, post

**Score item** (*moment*):
One thing that is scored or checked in at a station.
_Avoid_: Delmoment, task

**Check-in**:
A score item without points, showing that the patrol was there.

**Checkpoint**:
A station with nothing but check-ins, such as lunch.
_Avoid_: Using it for any station

**Start** and **Finish** (*start*, *mål*):
The stations with those roles on a given day.

**Start station** (*startkontroll*):
The station where a particular patrol begins its round.
_Avoid_: Start (that is the station with the start role)

**Distribution** (*fördelning*):
Spreading the patrols over start stations.

**Leg** (*sträcka*):
The way between two stations a patrol visits one after the other on the same day.

### Scoring and results

**Score** (*poäng*):
What a patrol currently has on a score item: points and any style points.

**Style points** (*stilpoäng*):
Points for how a task was done, given beside the ordinary points.

**Report** (*rapport*):
A score as sent in by a volunteer. It becomes the score unless it is a conflict, quarantined or refused.

**Comment** (*kommentar*, on the score page *anteckning*):
A volunteer's short text to the station lead and HQ about their own report. There is one per report, and other volunteers do not see it.

**Conflict** (*konflikt*):
Differing reports from two or more volunteers for the same patrol at the same station. The station lead or HQ decides which one counts, unless withdrawals leave no difference. Only HQ decides when it has already decided a score there.
_Avoid_: Using it when a volunteer changes their own report

**Quarantine** (*karantän*):
A report from a phone that no longer has permission, kept until HQ approves or rejects it.

**Place** (*placering*):
A patrol's rank in its class. Exact ties share it: 1, 2, 2, 4.

**Prize ceremony** (*prisutdelning*):
Revealing the results for an audience.

### On paper

**Station sign** (*kontrollskylt*):
The sign that hangs at a station, with its number and name.

**Code sheet** (*koder för funktionärer*, *koder för kontrollansvariga*):
A station's paper with an invite's QR code, given to those who will staff the station or to its station leads. It is not put up.
_Avoid_: Sign

**Backup mode** (*reservläge*):
When competition management has told all volunteers to score on paper.

**Reserve protocol** (*reservprotokoll*):
A station's paper list for noting scores.

**Scorecard** (*poängkort*):
A patrol's own paper card with its scores.

### Joining and privacy

**Invite** (*inbjudan*):
The QR code or link that lets volunteers join a station or the start & finish desk. A station can have a second one, for its station leads.

**Personal-data removal** (*ta bort personuppgifter*):
Permanently clearing everything that identifies a person from a closed competition. Results stay the same.
_Avoid_: Anonymisation, archiving

**Temporary access** (*tillfällig åtkomst*):
A site admin's time-limited, logged entry to a single competition.
