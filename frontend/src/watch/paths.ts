/** Dashboard live-view page for one browser (sign-in required). */
export const watchPath = (browserId: string) =>
  `/watch/${encodeURIComponent(browserId)}`;
