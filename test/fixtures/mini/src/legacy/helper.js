const path = require("node:path");

/** Join path parts under the app root. */
function resolveInRoot(...parts) {
  return path.join("/app", ...parts);
}

module.exports = { resolveInRoot };
