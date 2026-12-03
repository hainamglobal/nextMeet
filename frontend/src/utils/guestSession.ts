const GUEST_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

function storageKey(meetingId: string): string {
	return `meet_guest_session_${meetingId}`;
}

export function saveGuestSession(
	meetingId: string,
	guestId: string,
	guestName: string,
	status?: string,
): void {
	if (typeof sessionStorage !== "undefined") {
		sessionStorage.setItem("guest_id", guestId);
		sessionStorage.setItem("guest_name", guestName);
		sessionStorage.setItem("guest_meeting_id", meetingId);
		if (status) {
			sessionStorage.setItem("guest_status", status);
		}
	}
	if (typeof localStorage !== "undefined" && meetingId) {
		try {
			localStorage.setItem(
				storageKey(meetingId),
				JSON.stringify({
					guestId,
					guestName,
					savedAt: Date.now(),
				}),
			);
		} catch {
			// Ignore storage quota / private mode errors
		}
	}
}

export function getReusableGuestId(meetingId: string): string | undefined {
	if (!meetingId) return undefined;
	if (typeof sessionStorage !== "undefined") {
		const sessionGuestId = sessionStorage.getItem("guest_id");
		const sessionMeetingId = sessionStorage.getItem("guest_meeting_id");
		if (sessionGuestId && sessionMeetingId === meetingId) {
			return sessionGuestId;
		}
	}
	if (typeof localStorage !== "undefined") {
		try {
			const raw = localStorage.getItem(storageKey(meetingId));
			if (!raw) return undefined;
			const parsed = JSON.parse(raw) as {
				guestId?: unknown;
				savedAt?: unknown;
			};
			if (
				typeof parsed.guestId === "string" &&
				parsed.guestId &&
				typeof parsed.savedAt === "number" &&
				Date.now() - parsed.savedAt < GUEST_SESSION_TTL_MS
			) {
				return parsed.guestId;
			}
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function clearGuestSession(meetingId: string): void {
	if (typeof sessionStorage !== "undefined") {
		sessionStorage.removeItem("guest_id");
		sessionStorage.removeItem("guest_meeting_id");
		sessionStorage.removeItem("guest_status");
	}
	if (typeof localStorage !== "undefined" && meetingId) {
		try {
			localStorage.removeItem(storageKey(meetingId));
		} catch {
			// Ignore storage errors
		}
	}
}
