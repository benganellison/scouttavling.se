# No birth data; imports are parsed in the browser

We never store birth dates, birth years or personnummer, even though some classes have age limits. Organisers check ages outside the app. Most participants are children, and what we never receive we can't leak.

This is why import files are read **in the organiser's browser** and only the chosen, permitted columns are sent to the server. A Scoutnet export contains personnummer and addresses; the file itself never leaves the organiser's computer. The server refuses unknown fields as well.

## Consequences

- The app can't check age limits, and a feature that needs an age has to be turned down.
- An import can't be repeated or debugged on the server, since the file isn't there.

Details: [architecture 02 §7](../architecture/02-backend-and-domain.md).
