/** Editorial content types published on Compare the Cloud. */
export const CONTENT_TYPES = ['article', 'news', 'opinion'] as const;
export type ContentType = (typeof CONTENT_TYPES)[number];

/** Pragmatic email check shared between registration and operator scripts. */
export const EMAIL_PATTERN = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

const encoder = new TextEncoder();

/** Lowercase hex SHA-256 digest using Web Crypto APIs so it runs identically in workerd and Node. */
export const sha256Hex = async (value: string): Promise<string> => {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};
