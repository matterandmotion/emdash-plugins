/**
 * Browser helpers the components' scripts share: settings from `data-*`
 * attributes, the status line, busy buttons and safe redirects.
 */

/** Calls `setup` once for each element matching `selector`, now and after Astro page swaps. */
export function onEach(selector: string, setup: (root: HTMLElement) => void): void {
	const run = () => {
		for (const root of document.querySelectorAll<HTMLElement>(selector)) {
			if (root.dataset.mmReady) continue;
			root.dataset.mmReady = "1";
			setup(root);
		}
	};
	run();
	document.addEventListener("astro:page-load", run);
	// Back from checkout through the browser's cache: buttons work again.
	window.addEventListener("pageshow", (event) => {
		if (!event.persisted) return;
		for (const button of document.querySelectorAll<HTMLButtonElement>(
			'.mm-payments [aria-busy="true"]',
		)) {
			busy(button, false);
		}
	});
}

/** A JSON `data-*` attribute, or an empty object. */
export function jsonData<T extends Record<string, unknown>>(root: HTMLElement, name: string): T {
	try {
		const value = JSON.parse(root.dataset[name] ?? "{}");
		return (value && typeof value === "object" ? value : {}) as T;
	} catch {
		return {} as T;
	}
}

/** Shows `text` in the component's live region (`data-mm-payments-status`). */
export function say(root: HTMLElement, text: string, tone: "info" | "error" | "success" = "info") {
	const status = root.querySelector<HTMLElement>("[data-mm-payments-status]");
	if (!status) return;
	status.dataset.tone = tone;
	status.textContent = text;
}

/** Disables a button while a request runs, with `aria-busy` and an optional label. */
export function busy(button: HTMLButtonElement | null, on: boolean, label?: string): void {
	if (!button) return;
	if (on) {
		button.dataset.mmLabel ??= button.textContent ?? "";
		if (label) button.textContent = label;
	} else if (button.dataset.mmLabel !== undefined) {
		button.textContent = button.dataset.mmLabel;
		delete button.dataset.mmLabel;
	}
	button.disabled = on;
	button.setAttribute("aria-busy", on ? "true" : "false");
}

/** Goes to a checkout or billing page (https) or a path on this site; false for anything else. */
export function go(url: unknown): boolean {
	if (typeof url !== "string") return false;
	if (!/^https:\/\//i.test(url) && !/^\/(?![/\\])/.test(url)) return false;
	window.location.assign(url);
	return true;
}

/** The Turnstile token in the component's widget, if it has one. */
export function turnstileToken(root: HTMLElement): string | null {
	const input = root.querySelector<HTMLInputElement>('[name="cf-turnstile-response"]');
	return input?.value ? input.value : null;
}

/** Resets the component's Turnstile widget after a try (its tokens work once). */
export function resetTurnstile(root: HTMLElement): void {
	const widget = root.querySelector<HTMLElement>(".cf-turnstile");
	const turnstile = (window as { turnstile?: { reset(target?: HTMLElement): void } }).turnstile;
	if (widget && turnstile) {
		try {
			turnstile.reset(widget);
		} catch {
			// The widget hasn't rendered yet.
		}
	}
}
