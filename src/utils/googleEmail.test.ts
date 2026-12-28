import type { Profile } from 'passport-google-oauth20';
import { googleEmailAuthority } from './googleEmail';

function googleProfile(email: string, email_verified: unknown = true, hd?: unknown) {
  return {
    provider: 'google', id: '123',
    emails: [{ value: email, verified: email_verified }],
    _json: { sub: '123', email, email_verified, hd },
  } as Profile;
}

it('recognises a verified Gmail inbox and a verified Workspace account with a hosted domain', () => {
  expect(googleEmailAuthority(googleProfile('Name+tag@GMAIL.COM'))).toBe('gmail');
  expect(googleEmailAuthority(googleProfile('me@my.org', true, 'my.org'))).toBe('workspace');
});

it.each([
  googleProfile('me@gmail.com', false),
  googleProfile('me@my.org', false, 'my.org'),
  googleProfile('me@gmail.com', 'true'),
  googleProfile('me@my.org', true),
  googleProfile('me@notgmail.com'),
  googleProfile('me@gmail.com.other.example'),
  googleProfile('me@other.example@gmail.com'),
  googleProfile('me@my.org', true, '  '),
  googleProfile('me@my.org', true, '*'),
  googleProfile('me@my.org', true, true),
  { ...googleProfile('me@gmail.com'), id: 'different' },
  { ...googleProfile('me@gmail.com'), emails: [{ value: 'other@gmail.com', verified: true }] },
  { ...googleProfile('me@gmail.com'), emails: [{ value: 'me@gmail.com', verified: false }] },
  { ...googleProfile('me@gmail.com'), emails: [] },
  { ...googleProfile('me@gmail.com'), _json: undefined },
  { ...googleProfile('me@gmail.com'), _json: { sub: '123', email: 'me@gmail.com' } },
])('requires confirmation for non-authoritative or inconsistent Google evidence %#', profile => {
  expect(googleEmailAuthority(profile as Profile)).toBeNull();
});
