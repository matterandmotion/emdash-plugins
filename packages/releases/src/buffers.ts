/**
 * Release buffers: how many entries each scheduled series has queued, and
 * which are running low. A series counts only when it has a posting schedule
 * and isn't on hiatus.
 */
import { onHiatus, type SeriesRelease } from "./fields.js";
import { describeSchedule, parseSchedule } from "./schedule.js";

/** Most scheduled entries counted per series (and collection) in one read. */
export const BUFFER_COUNT_LIMIT = 100;

export interface BufferReport {
	series: string;
	title: string | null;
	/** The schedule as understood, such as "Mon, Thu 09:00 UTC"; null when it couldn't be read. */
	schedule: string | null;
	/** The schedule as typed, when it couldn't be read. */
	unreadable: string | null;
	onHiatus: boolean;
	/** Entries scheduled and not yet released (counted up to 100 per collection). */
	scheduled: number;
	/**
	 * False when this check didn't count the series (more series than one
	 * call can count; the hourly check takes them in turn). `low` is then false.
	 */
	counted: boolean;
	threshold: number;
	low: boolean;
}

/**
 * Series whose queue can run low (a readable schedule, not on hiatus), in
 * slug order: the ones worth counting.
 */
export function bufferCandidates(
	series: Readonly<Record<string, SeriesRelease>>,
	options: { timeZone: string; now: Date },
): string[] {
	return Object.entries(series)
		.filter(
			([, release]) =>
				release.unpublished !== true &&
				Boolean(release.schedule) &&
				parseSchedule(release.schedule, options.timeZone) !== null &&
				!onHiatus(release, options.now),
		)
		.map(([slug]) => slug)
		.sort((a, b) => a.localeCompare(b));
}

export function bufferReports(
	series: Readonly<Record<string, SeriesRelease>>,
	scheduledBySeries: ReadonlyMap<string, number>,
	options: {
		timeZone: string;
		threshold: number;
		now: Date;
		/** Series this check didn't count. */
		uncounted?: ReadonlySet<string>;
	},
): BufferReport[] {
	const reports: BufferReport[] = [];
	for (const [slug, release] of Object.entries(series)) {
		if (!release.schedule || release.unpublished === true) continue;
		const schedule = parseSchedule(release.schedule, options.timeZone);
		const paused = onHiatus(release, options.now);
		const scheduled = scheduledBySeries.get(slug) ?? 0;
		const counted = !options.uncounted?.has(slug);
		reports.push({
			series: slug,
			title: release.title ?? null,
			schedule: schedule ? describeSchedule(schedule) : null,
			unreadable: schedule ? null : release.schedule,
			onHiatus: paused,
			scheduled,
			counted,
			threshold: options.threshold,
			low:
				counted &&
				Boolean(schedule) &&
				!paused &&
				options.threshold > 0 &&
				scheduled < options.threshold,
		});
	}
	return reports.sort((a, b) => a.series.localeCompare(b.series));
}

function queued(report: BufferReport): string {
	return report.scheduled === 0
		? "has nothing scheduled"
		: `has ${report.scheduled} ${report.scheduled === 1 ? "entry" : "entries"} scheduled`;
}

/** The alert email for a series running low. */
export function bufferAlert(
	report: BufferReport,
	siteName: string,
): { subject: string; text: string } {
	const name = report.title ?? report.series;
	return {
		subject: `${name} ${queued(report)}`,
		text: [
			`${name} ${queued(report)} on ${siteName}. The alert threshold is ${report.threshold}.`,
			"",
			`Release schedule: ${report.schedule ?? "not set"}.`,
			"",
			"Schedule more entries, or put the series on hiatus to pause these alerts. You'll get at most one of these a day per series.",
		].join("\n"),
	};
}

/**
 * One email about every series running low (one bridge call however many
 * there are). A single series gets `bufferAlert()`'s email.
 */
export function bufferDigest(
	reports: readonly BufferReport[],
	siteName: string,
): { subject: string; text: string } {
	const [only] = reports;
	if (reports.length === 1 && only) return bufferAlert(only, siteName);
	const threshold = reports[0]?.threshold ?? 0;
	return {
		subject: `${reports.length} series are running low on ${siteName}`,
		text: [
			`${reports.length} series are running low on ${siteName}. The alert threshold is ${threshold}.`,
			"",
			...reports.map(
				(report) =>
					`- ${report.title ?? report.series} ${queued(report)} (release schedule: ${report.schedule ?? "not set"}).`,
			),
			"",
			"Schedule more entries, or put a series on hiatus to pause its alerts. You'll get at most one alert a day per series.",
		].join("\n"),
	};
}
