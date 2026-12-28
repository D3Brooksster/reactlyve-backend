// PGlite dynamically imports Node's filesystem to load PostgreSQL's WASM.
// Load it in the native Node environment so Jest needs no experimental VM flags.
const { TestEnvironment } = require('jest-environment-node');
const { PGlite } = require('@electric-sql/pglite');

module.exports = class PostgresEnvironment extends TestEnvironment {
  async setup() {
    await super.setup();
    this.global.PGlite = PGlite;
  }
};
