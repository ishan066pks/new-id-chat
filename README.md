# ID Chat
Messaging with no phone number or email. Needs Node.js 18+. No packages to install.

## Run
    node server.js
Open http://localhost:3000. To test two users, use a normal window and a private window.

## Put it online free (Render + Turso)
1. turso.tech: sign up, create a database, copy its URL and create a read/write token.
2. github.com: create a private repository and upload server.js, package.json and the public folder.
3. render.com: New > Web Service > pick the repository.
   Build command: `npm install`. Start command: `node server.js`. Instance type: Free.
4. Add environment variables `TURSO_URL` and `TURSO_TOKEN`, then deploy.

Never put the token in your code or on GitHub.

## Limits of this version
- Not end-to-end encrypted: whoever runs the server can read messages. HTTPS only protects them in transit.
- Lost secret key = lost account.
- All data is saved as one record that is rewritten on each change: fine for a small group, use proper tables to grow.
- Text only; one server instance only.
- Before opening to the public, add abuse reporting and account/message deletion.
