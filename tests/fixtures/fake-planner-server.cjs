// A stand-in for app/server.py in the desktop app's tests: prints the same ready line, answers
// /api/health, and stops when its standard input ends (like --exit-with-parent).
// --fail: refuses at once, the way server.py does when another process holds the database.
// --silent: starts but never prints the ready line (a server that hangs before it is ready).
const http = require('node:http');

if (process.argv.includes('--fail')) {
  console.log('PI Planner stopped safely: Another PI Planner process owns this database. Stop it before starting or upgrading.');
  process.exit(1);
}
const server = http.createServer((request, response) => {
  if (request.url === '/api/health') {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: true, database: 'ok', version: 'test', databaseId: process.env.FAKE_DATABASE_ID || '' }));
  } else {
    response.writeHead(404);
    response.end();
  }
});
server.listen(0, '127.0.0.1', () => {
  if (!process.argv.includes('--silent')) console.log(`PI Planner: http://127.0.0.1:${server.address().port}`);
});
const stop = () => {
  console.log('PI Planner stopped: the desktop app closed.');
  server.close(() => process.exit(0));
  server.closeAllConnections();
};
process.stdin.on('end', stop);
process.stdin.resume();
