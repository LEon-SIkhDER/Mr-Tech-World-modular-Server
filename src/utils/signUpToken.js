const crypto = require('crypto');

const CHARS = '0123456789abcdef';

const ROLE_TOKEN_CODES = {
    admin: 'in',
    staff: 'ff',
};

/** Generate a cryptographically random lowercase alphanumeric segment. */
function randomSegment(length = 6) {
    let result = '';
    for (let i = 0; i < length; i++) {
        result += CHARS[crypto.randomInt(0, CHARS.length)];
    }
    return result;
}

/** Format a Date as YYYYMMDDHHmmss (14 digits). */
function formatTimestamp(date = new Date()) {
    const pad = (n) => String(n).padStart(2, '0');
    return (
        String(date.getFullYear()) +
        pad(date.getMonth() + 1) +
        pad(date.getDate()) +
        pad(date.getHours()) +
        pad(date.getMinutes()) +
        pad(date.getSeconds())
    );
}

/**
 * Generate a 24-character MongoDB-ObjectId-style sign-up token (e.g. a7f2c920261226012442in4b).
 * Layout: 6 random hex chars + 14-digit timestamp (YYYYMMDDHHmmss) + 2-char role code (`in` for `admin`, `ff` for `staff`) + 2 random hex chars.
 */
function generateSignUpToken(role, now = new Date()) {
    const normalizedRole = String(role || '').trim().toLowerCase();
    const roleCode = ROLE_TOKEN_CODES[normalizedRole];
    if (!roleCode) {
        throw new Error('Invalid role. Expected "admin" or "staff".');
    }

    return `${randomSegment(6)}${formatTimestamp(now)}${roleCode}${randomSegment(2)}`;
}

module.exports = {
    ROLE_TOKEN_CODES,
    generateSignUpToken,
};
