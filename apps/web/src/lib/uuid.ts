/** The ids of our rows, and of commands from phones. Checked before a query: PostgreSQL's error for something else repeats it. */
export const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
