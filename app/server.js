/**
 * app/server.js
 * ─────────────
 * Entry point: starts the HTTP listener.
 * Separated from app.js so tests can require the app without binding a port.
 */

const { app } = require("./app");
const config = require("./config");

app.listen(config.PORT, "0.0.0.0", () => {
  console.log(
    `${new Date().toISOString()}  INFO  Server listening on port ${config.PORT} (${config.APP_ENV})`
  );
});
