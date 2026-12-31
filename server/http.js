// Every route goes through wrap(). A module that throws badRequest/notFound
// (errors.js) is answered with that status and its message; anything else is a
// failure worth logging, and Plaid's own error message is passed on when there
// is one. Async handlers need it either way: Express 4 doesn't catch a
// rejected promise, and the request would hang.
export const wrap = (fn) => (req, res) => Promise.resolve().then(() => fn(req, res)).catch((e) => {
  if (e?.status >= 400 && e.status < 500) return res.status(e.status).json({ error: e.message });
  console.error(e?.response?.data || e);
  res.status(500).json({ error: e?.response?.data?.error_message || e.message });
});
