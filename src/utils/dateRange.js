const SHOP_TIMEZONE = 'Asia/Dhaka';
const SHOP_OFFSET = '+06:00';
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isValidDateOnly(dateStr) {
    const clean = String(dateStr || '').trim();
    const match = DATE_ONLY_RE.exec(clean);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const probe = new Date(Date.UTC(year, month - 1, day));
    return (
        probe.getUTCFullYear() === year &&
        probe.getUTCMonth() === month - 1 &&
        probe.getUTCDate() === day
    );
}

function getDhakaDateStr(dateInput = new Date()) {
    if (typeof dateInput === 'string' && isValidDateOnly(dateInput.trim())) {
        return dateInput.trim();
    }
    const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
    if (Number.isNaN(dt.getTime())) {
        return new Date().toLocaleDateString('en-CA', { timeZone: SHOP_TIMEZONE });
    }
    return dt.toLocaleDateString('en-CA', { timeZone: SHOP_TIMEZONE });
}

function addCalendarDays(dateStr, deltaDays) {
    const match = DATE_ONLY_RE.exec(String(dateStr || '').trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const next = new Date(Date.UTC(year, month - 1, day + deltaDays));
    const y = String(next.getUTCFullYear()).padStart(4, '0');
    const m = String(next.getUTCMonth() + 1).padStart(2, '0');
    const d = String(next.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getDhakaTimeParts(dateInput = new Date()) {
    const dt = dateInput instanceof Date ? dateInput : new Date(dateInput);
    const safeDt = Number.isNaN(dt.getTime()) ? new Date() : dt;
    const parts = new Intl.DateTimeFormat('en-GB', {
        timeZone: SHOP_TIMEZONE,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false
    }).formatToParts(safeDt);

    const hour = (parts.find((p) => p.type === 'hour')?.value || '00').replace('24', '00');
    const minute = parts.find((p) => p.type === 'minute')?.value || '00';
    const second = parts.find((p) => p.type === 'second')?.value || '00';
    return { hour, minute, second };
}

/**
 * Converts a user-supplied date ("YYYY-MM-DD", ISO string, or Date) into a BSON Date.
 * - Empty/invalid input returns `refDate` (as Date).
 * - "YYYY-MM-DD" matching `refDate`'s Dhaka calendar day returns `refDate` verbatim.
 * - Any other "YYYY-MM-DD" preserves `refDate`'s Dhaka HH:mm:ss time-of-day at +06:00.
 */
function resolveDhakaBusinessDate(dateInput, refDate = new Date()) {
    const safeRef =
        refDate instanceof Date && !Number.isNaN(refDate.getTime())
            ? refDate
            : new Date(refDate || Date.now());
    const fallbackRef = Number.isNaN(safeRef.getTime()) ? new Date() : safeRef;

    if (dateInput === undefined || dateInput === null || dateInput === '') {
        return fallbackRef;
    }

    if (dateInput instanceof Date) {
        return Number.isNaN(dateInput.getTime()) ? fallbackRef : dateInput;
    }

    if (typeof dateInput === 'string') {
        const trimmed = dateInput.trim();
        if (!trimmed) return fallbackRef;

        if (DATE_ONLY_RE.test(trimmed)) {
            if (!isValidDateOnly(trimmed)) return fallbackRef;
            if (trimmed === getDhakaDateStr(fallbackRef)) {
                return fallbackRef;
            }
            const { hour, minute, second } = getDhakaTimeParts(fallbackRef);
            const composed = new Date(`${trimmed}T${hour}:${minute}:${second}${SHOP_OFFSET}`);
            return Number.isNaN(composed.getTime()) ? fallbackRef : composed;
        }

        const parsed = new Date(trimmed);
        return Number.isNaN(parsed.getTime()) ? fallbackRef : parsed;
    }

    const parsed = new Date(dateInput);
    return Number.isNaN(parsed.getTime()) ? fallbackRef : parsed;
}

/**
 * Returns a MongoDB half-open BSON Date range `{ $gte, $lt }` for Asia/Dhaka business days.
 * Example for "2026-12-29":
 *   { $gte: 2026-12-28T18:00:00.000Z, $lt: 2026-12-29T18:00:00.000Z }
 */
function buildDhakaDateRange(startDate, endDate) {
    const range = {};

    if (startDate !== undefined && startDate !== null && String(startDate).trim() !== '') {
        const cleanStart = String(startDate).trim();
        let startDayStr = null;
        if (DATE_ONLY_RE.test(cleanStart)) {
            if (isValidDateOnly(cleanStart)) {
                startDayStr = cleanStart;
            }
        } else {
            const dt = new Date(cleanStart);
            if (!Number.isNaN(dt.getTime())) {
                startDayStr = getDhakaDateStr(dt);
            }
        }
        if (startDayStr) {
            range.$gte = new Date(`${startDayStr}T00:00:00.000${SHOP_OFFSET}`);
        }
    }

    if (endDate !== undefined && endDate !== null && String(endDate).trim() !== '') {
        const cleanEnd = String(endDate).trim();
        let endDayStr = null;
        if (DATE_ONLY_RE.test(cleanEnd)) {
            if (isValidDateOnly(cleanEnd)) {
                endDayStr = cleanEnd;
            }
        } else {
            const dt = new Date(cleanEnd);
            if (!Number.isNaN(dt.getTime())) {
                endDayStr = getDhakaDateStr(dt);
            }
        }
        if (endDayStr) {
            const nextDayStr = addCalendarDays(endDayStr, 1);
            if (nextDayStr) {
                range.$lt = new Date(`${nextDayStr}T00:00:00.000${SHOP_OFFSET}`);
            }
        }
    }

    return Object.keys(range).length > 0 ? range : null;
}

module.exports = {
    SHOP_TIMEZONE,
    SHOP_OFFSET,
    isValidDateOnly,
    getDhakaDateStr,
    addCalendarDays,
    getDhakaTimeParts,
    resolveDhakaBusinessDate,
    buildDhakaDateRange
};
