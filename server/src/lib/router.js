import express from 'express';

/**
 * An Express router whose async handlers report their errors. Express 4 ignores a rejected promise, which would leave
 * the browser waiting forever; here it reaches the error handler in index.js and gets a proper answer.
 */
export function Router(options) {
  const router = express.Router(options);
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    const register = router[method].bind(router);
    router[method] = (path, ...handlers) => register(path, ...handlers.flat().map(reportErrors));
  }
  return router;
}

function reportErrors(handler) {
  return (req, res, next) => {
    try {
      Promise.resolve(handler(req, res, next)).catch(next);
    } catch (err) {
      next(err);
    }
  };
}
