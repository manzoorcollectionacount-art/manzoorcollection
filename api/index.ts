import { app } from '../src/backend/app.js';

// Disable default body parser so Express middleware can handle custom stream parsing natively on Vercel
export const config = {
  api: {
    bodyParser: false,
  },
};

export default async function handler(req: any, res: any) {
  try {
    // If platform pre-parsed req.body before disabling bodyParser, prevent express.json() from waiting on a drained stream
    if (req && req.body !== undefined && req._body === undefined && req.readableEnded) {
      req._body = true;
    }
    return app(req, res);
  } catch (err: any) {
    console.error('Vercel API Handler Error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(
        JSON.stringify({
          error:
            typeof err?.message === 'string' && err.message
              ? err.message
              : 'Server initialization failed.',
        })
      );
    }
  }
}
