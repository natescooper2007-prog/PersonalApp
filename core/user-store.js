// Database access for users and sessions.

function createUserStore(database) {
  return {
    async createUser({ username, passwordHash, timeZone, role = "owner" }) {
      const { rows } = await database.query(
        `INSERT INTO users (username, password_hash, time_zone, role)
         VALUES ($1, $2, $3, $4)
         RETURNING id, username, time_zone, role`,
        [username, passwordHash, timeZone, role]
      );
      return rows[0];
    },

    async setPassword(username, passwordHash) {
      const { rowCount } = await database.query(
        "UPDATE users SET password_hash = $2, updated_at = NOW() WHERE username = $1",
        [username, passwordHash]
      );
      if (rowCount > 0) {
        await database.query(
          "DELETE FROM sessions WHERE user_id = (SELECT id FROM users WHERE username = $1)",
          [username]
        );
      }
      return rowCount > 0;
    },

    async findUserByUsername(username) {
      const { rows } = await database.query(
        "SELECT id, username, password_hash, time_zone, role, disabled_at FROM users WHERE username = $1",
        [username]
      );
      return rows[0] || null;
    },

    async createSession({ tokenHash, userId, expiresAt }) {
      await database.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)",
        [tokenHash, userId, expiresAt]
      );
      // Housekeeping: drop this user's expired sessions.
      await database.query(
        "DELETE FROM sessions WHERE user_id = $1 AND expires_at <= NOW()",
        [userId]
      );
    },

    async getSession(tokenHash) {
      const { rows } = await database.query(
        `SELECT users.id, users.username, users.time_zone, users.role
         FROM sessions JOIN users ON users.id = sessions.user_id
         WHERE sessions.token_hash = $1 AND sessions.expires_at > NOW()
           AND users.disabled_at IS NULL`,
        [tokenHash]
      );
      return rows[0] || null;
    },

    async deleteSession(tokenHash) {
      await database.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
    }
  };
}

module.exports = { createUserStore };
