/**
 * @spfn/auth - The terminal link page refuses boot where it could not answer (#524)
 *
 * Rows C3 and C5 of the #524 case table, and C3b and C3c. Driven through
 * `afterInfrastructure`, as unit/second-factor-policy.test.ts drives its boot
 * rows: every assert runs there before the database is touched, so a refusal
 * is the wiring under test. The read itself (C2, C4) is in
 * integration/auth-channels.test.ts.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __resetChannelsForTests } from '@/server/lib/channels-config';
import { terminalLinkPage } from '@/server/lib/terminal-link-page';
import { createAuthLifecycle } from '@/server/lifecycle';

describe('the terminal link page at boot (#524)', () =>
{
    beforeEach(() =>
    {
        vi.stubEnv('SPFN_AUTH_TERMINAL_LINK_PATH', '/admin/terminal');
        vi.stubEnv('SPFN_APP_URL', 'https://app.example.com');
        vi.stubEnv('NEXT_PUBLIC_SPFN_APP_URL', '');
    });

    afterEach(() =>
    {
        __resetChannelsForTests();
        vi.unstubAllEnvs();
    });

    it('C3 (#524): the variable set with no app URL refuses boot, naming both app URL variables', async () =>
    {
        vi.stubEnv('SPFN_APP_URL', '');

        await expect(createAuthLifecycle({}).afterInfrastructure!())
            .rejects.toThrow(/SPFN_AUTH_TERMINAL_LINK_PATH is set, but no app URL is.*NEXT_PUBLIC_SPFN_APP_URL or SPFN_APP_URL/);
    });

    it('C3b (#524): a variable that names no page on the app refuses boot', async () =>
    {
        vi.stubEnv('SPFN_AUTH_TERMINAL_LINK_PATH', '//attacker.example');

        await expect(createAuthLifecycle({}).afterInfrastructure!())
            .rejects.toThrow(/SPFN_AUTH_TERMINAL_LINK_PATH names no page/);
    });

    it('C3c (#524): a query alone names no page and refuses boot; a path with a query keeps it', async () =>
    {
        vi.stubEnv('SPFN_AUTH_TERMINAL_LINK_PATH', '?terminal=true');

        await expect(createAuthLifecycle({}).afterInfrastructure!())
            .rejects.toThrow(/SPFN_AUTH_TERMINAL_LINK_PATH names no page/);

        vi.stubEnv('SPFN_AUTH_TERMINAL_LINK_PATH', '/admin/terminal?from=cli');

        expect(terminalLinkPage()).toMatchObject({ offered: true, pageUrl: 'https://app.example.com/admin/terminal?from=cli' });
    });

    it('C5 (#524): the variable set while deviceLink is off refuses boot, naming the channel', async () =>
    {
        await expect(createAuthLifecycle({ channels: { deviceLink: false } }).afterInfrastructure!())
            .rejects.toThrow(/SPFN_AUTH_TERMINAL_LINK_PATH is set, but the deviceLink channel is off/);
    });
});
