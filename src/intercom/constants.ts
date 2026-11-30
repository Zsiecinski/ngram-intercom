// The Intercom API version is set here and nowhere else.
export const INTERCOM_VERSION = '2.18';

export type IntercomRegion = 'us' | 'eu' | 'au';

export const INTERCOM_BASE_URLS: Record<IntercomRegion, string> = {
  us: 'https://api.intercom.io',
  eu: 'https://api.eu.intercom.io',
  au: 'https://api.au.intercom.io',
};
