/**
 * Release schedules: a series' posting days and time, such as
 * "Mon, Thu 09:00 America/New_York", and the next free release slots.
 * Pure functions; time zones go through `Intl`, so daylight saving is handled.
 */

export interface ReleaseSchedule {
	/** Weekdays, 0 = Sunday … 6 = Saturday, sorted. */
	days: number[];
	hour: number;
	minute: number;
	/** IANA time zone. */
	timeZone: string;
}

const DAY_NAMES: Record<string, number[]> = {
	sun: [0],
	sunday: [0],
	mon: [1],
	monday: [1],
	tue: [2],
	tues: [2],
	tuesday: [2],
	wed: [3],
	wednesday: [3],
	thu: [4],
	thur: [4],
	thurs: [4],
	thursday: [4],
	fri: [5],
	friday: [5],
	sat: [6],
	saturday: [6],
	daily: [0, 1, 2, 3, 4, 5, 6],
	everyday: [0, 1, 2, 3, 4, 5, 6],
	weekdays: [1, 2, 3, 4, 5],
	weekends: [0, 6],
};
const TIME = /^([01]?\d|2[0-3])[:.]([0-5]\d)$/;
const FILLER = new Set(["and", "&", "at", "every"]);

/** True when `Intl` knows the time zone. */
export function isTimeZone(value: string): boolean {
	try {
		new Intl.DateTimeFormat("en-US", { timeZone: value });
		return true;
	} catch {
		return false;
	}
}

/**
 * Parses a schedule: days (names, "daily", "weekdays" or "weekends"), a 24-hour
 * time (default 09:00) and an optional time zone (default `fallbackTimeZone`).
 * Returns null when there are no days or a word isn't understood.
 */
export function parseSchedule(value: unknown, fallbackTimeZone: string): ReleaseSchedule | null {
	if (typeof value !== "string" || value.trim() === "") return null;
	const days = new Set<number>();
	let hour = 9;
	let minute = 0;
	let timeZone = fallbackTimeZone;
	for (const word of value.trim().split(/[\s,;]+/)) {
		const lower = word.toLowerCase();
		if (lower === "" || FILLER.has(lower)) continue;
		const named = DAY_NAMES[lower];
		const time = TIME.exec(lower);
		if (named) {
			for (const day of named) days.add(day);
		} else if (time) {
			hour = Number(time[1]);
			minute = Number(time[2]);
		} else if ((word.includes("/") || lower === "utc") && isTimeZone(word)) {
			timeZone = lower === "utc" ? "UTC" : word;
		} else {
			return null;
		}
	}
	if (days.size === 0 || !isTimeZone(timeZone)) return null;
	return { days: [...days].sort((a, b) => a - b), hour, minute, timeZone };
}

/** A schedule as text, such as "Mon, Thu 09:00 UTC". */
export function describeSchedule(schedule: ReleaseSchedule): string {
	const names = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
	const time = `${String(schedule.hour).padStart(2, "0")}:${String(schedule.minute).padStart(2, "0")}`;
	return `${schedule.days.map((day) => names[day]).join(", ")} ${time} ${schedule.timeZone}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
	let format = formatters.get(timeZone);
	if (!format) {
		format = new Intl.DateTimeFormat("en-US", {
			timeZone,
			hourCycle: "h23",
			year: "numeric",
			month: "numeric",
			day: "numeric",
			hour: "numeric",
			minute: "numeric",
			second: "numeric",
		});
		formatters.set(timeZone, format);
	}
	return format;
}

/** The wall-clock date and time in `timeZone` at `instant`. */
export function wallClock(
	instant: number,
	timeZone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
	const parts: Record<string, number> = {};
	for (const part of formatter(timeZone).formatToParts(new Date(instant))) {
		if (part.type !== "literal") parts[part.type] = Number(part.value);
	}
	return {
		year: parts.year ?? 1970,
		month: parts.month ?? 1,
		day: parts.day ?? 1,
		hour: (parts.hour ?? 0) % 24,
		minute: parts.minute ?? 0,
		second: parts.second ?? 0,
	};
}

/** How far `timeZone` is ahead of UTC at `instant`, in milliseconds. */
function offset(instant: number, timeZone: string): number {
	const wall = wallClock(instant, timeZone);
	const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
	return asUtc - Math.floor(instant / 1000) * 1000;
}

/**
 * The instant a wall-clock time happens in `timeZone`. A time skipped by a
 * daylight-saving jump moves forward by the jump; a repeated one takes the
 * first occurrence.
 */
export function zonedTime(
	date: { year: number; month: number; day: number },
	hour: number,
	minute: number,
	timeZone: string,
): number {
	const naive = Date.UTC(date.year, date.month - 1, date.day, hour, minute);
	const first = naive - offset(naive, timeZone);
	const second = naive - offset(first, timeZone);
	const shows = (instant: number) => {
		const wall = wallClock(instant, timeZone);
		return wall.hour === hour && wall.minute === minute && wall.day === date.day;
	};
	const valid = [first, second].filter(shows);
	// Repeated time (clocks go back): the first occurrence.
	if (valid.length > 0) return Math.min(...valid);
	// Skipped time (clocks go forward): the same moment as the time before the jump.
	return Math.max(first, second);
}

/** Longest look-ahead for free slots: about two years. */
const MAX_DAYS = 800;

/**
 * The next `count` release times after `after` (exclusive) that aren't taken.
 * `taken` holds instants (milliseconds) already used by scheduled entries or
 * reservations; they're compared to the minute.
 */
export function nextSlots(
	schedule: ReleaseSchedule,
	after: number,
	count: number,
	taken: ReadonlySet<number>,
): number[] {
	const slots: number[] = [];
	const start = wallClock(after, schedule.timeZone);
	const startDate = Date.UTC(start.year, start.month - 1, start.day);
	for (let offsetDays = 0; offsetDays < MAX_DAYS && slots.length < count; offsetDays++) {
		const local = new Date(startDate + offsetDays * 86_400_000);
		if (!schedule.days.includes(local.getUTCDay())) continue;
		const instant = zonedTime(
			{ year: local.getUTCFullYear(), month: local.getUTCMonth() + 1, day: local.getUTCDate() },
			schedule.hour,
			schedule.minute,
			schedule.timeZone,
		);
		if (instant <= after || taken.has(toMinute(instant))) continue;
		slots.push(instant);
	}
	return slots;
}

/** An instant rounded down to the minute, the precision slots are compared at. */
export function toMinute(instant: number): number {
	return Math.floor(instant / 60_000) * 60_000;
}
