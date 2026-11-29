export const APPLE_POPULARITY_URL =
  "https://app-ads.apple.com/cm/api/v2/keywords/popularities";

export function isAppleSignInUrl(value: unknown): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      url.origin === "https://idmsa.apple.com" &&
      ["/idmswebauth/signin", "/appleauth/auth/signin"].includes(
        url.pathname.toLowerCase()
      )
    );
  } catch {
    return false;
  }
}
