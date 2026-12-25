# S3 Migration Scheduler client

The React client, built with [Vite](https://vite.dev/) and tested with [Vitest](https://vitest.dev/). It needs Node.js 22.12 or later.

## Scripts

Run these in the `client` folder after `npm install`.

### `npm start`

Starts the development server at [http://localhost:3000](http://localhost:3000). The page updates when you make edits. The port is fixed because the server accepts requests from this address, so the command stops if port 3000 is in use.

### `npm test`

Runs the tests once. Use `npx vitest` to run them again on every change.

### `npm run build`

Checks the types and builds the app for production into the `build` folder. The server, the Docker image and the desktop package read that folder.

## Settings

Set these in the environment, or in a `.env` file in this folder, before `npm start` or `npm run build`. The values become part of the built files, so do not put secrets in them. The names are the same as before the move to Vite, and only names that start with `REACT_APP_` reach the client.

| Variable | Default | Purpose |
|----------|---------|---------|
| `REACT_APP_API_URL` | `http://localhost:5000/api` | Address of the API, also used for server-sent events |
| `REACT_APP_WS_URL` | `ws://localhost:5000` | Address of the WebSocket |
