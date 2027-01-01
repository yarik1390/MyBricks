import { describe, expect, it } from 'vitest';
import { oauthRedirectUri } from './routes/google-sync';

describe('Google Sheets OAuth redirect', () => {
  it('uses the pinned, registered origin whichever host the request came in on', () => {
    const env = { GOOGLE_OAUTH_REDIRECT_ORIGIN: 'https://registered.example/' } as any;
    expect(oauthRedirectUri(env, 'https://api.bricksvault.app/api/google/auth?code=x')).toBe('https://registered.example/api/google/oauth');
  });
  it("falls back to the request's own origin when nothing valid is pinned", () => {
    expect(oauthRedirectUri({} as any, 'https://api.bricksvault.app/api/google/oauth?code=y')).toBe('https://api.bricksvault.app/api/google/oauth');
    expect(oauthRedirectUri({ GOOGLE_OAUTH_REDIRECT_ORIGIN: 'not a url' } as any, 'https://a.example/x')).toBe('https://a.example/api/google/oauth');
  });
});
