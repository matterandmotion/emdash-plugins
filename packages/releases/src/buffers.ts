/**
 * Release buffers: how many entries each scheduled series has queued, and
 * which are running low. A series counts only when it has a posting schedule
 * and isn't on hiatus.
 */
import { onHiatus, type SeriesRelease } from "./fields.js";
import { describeSchedule, parseSchedule } from "./schedule.js";

export interface BufferReport {
	series: string;
	title: string | null;
	/** The schedule as understood, such as "Mon, Thu 09:00 UTC"; null when it couldn't be read. */
	schedule: string | null;
	/** The schedule as typed, when it couldn't be read. */
	unreadable: string | null;
	onHiatus: boolean;
	/** Entries scheduled and not yet released. */
	scheduled: number;
	threshold: number;
	low: boolean;
}

export function bufferReports(
	series: Readonly<Record<string, SeriesRelease>>,
	scheduledBySeries: ReadonlyMap<string, number>,
	options: { timeZone: string; threshold: number; now: Date },
): BufferReport[] {
	const reports: BufferReport[] = [];
	for (const [slug, release] of Object.entries(series)) {
		if (!release.schedule) continue;
		const schedule = parseSchedule(release.schedule, options.timeZone);
		const paused = onHiatus(release, options.now);
		const scheduled = scheduledBySeries.get(slug) ?? 0;
		reports.push({
			series: slug,
			title: release.title ?? null,
			schedule: schedule ? describeSchedule(schedule) : null,
			unreadable: schedule ? null : release.schedule,
			onHiatus: paused,
			scheduled,
			threshold: options.threshold,
			low: Boolean(schedule) && !paused && options.threshold > 0 && scheduled < options.threshold,
		});
	}
	return reports.sort((a, b) => a.series.localeCompare(b.series));
}

/** The alert email for a series running low. */
export function bufferAlert(
	report: BufferReport,
	siteName: string,
): { subject: string; text: string } {
	const name = report.title ?? report.series;
	const queued =
		report.scheduled === 0
			? "has nothing scheduled"
			: `has ${report.scheduled} ${report.scheduled === 1 ? "entry" : "entries"} scheduled`;
	return {
		subject: `${name} ${queued}`,
		text: [
			`${name} ${queued} on ${siteName}. The alert threshold is ${report.threshold}.`,
			"",
			`Release schedule: ${report.schedule ?? "not set"}.`,
			"",
			"Schedule more entries, or put the series on hiatus to pause these alerts. You'll get at most one of these a day per series.",
		].join("\n"),
	};
}
