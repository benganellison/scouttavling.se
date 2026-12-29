# PostgreSQL for everything

Data, sessions, uploaded images and the live-update feed all live in one PostgreSQL database, with no object storage, message broker or cache server beside it. Volunteers run this service, so one thing to operate and one thing to back up and restore matters more than using the ideal tool for each job.

Images are the surprising part. They are a few logos and covers per competition, at most 2 MB each, behind one module so the storage can be swapped. We revisit this only if uploads grow a lot, for example photos of paper protocols ([architecture 05 §6](../architecture/05-series-and-archive.md)).
