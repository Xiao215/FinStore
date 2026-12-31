// Errors the person can do something about. A module throws one of these for
// bad input or a thing that isn't there, and the route wrapper in index.js
// answers with its status and message; anything else is a bug and a 500.
//
// Without the distinction every route had to choose between catching all errors
// as 400 (hiding real failures as "your input was wrong") and catching none
// (answering "the name is required" with a server error).

export const badRequest = (message) => Object.assign(new Error(message), { status: 400 });
export const notFound = (message = 'not found') => Object.assign(new Error(message), { status: 404 });
