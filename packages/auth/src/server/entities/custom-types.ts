/**
 * @spfn/auth - Custom Drizzle PostgreSQL Column Types
 */

import { customType } from 'drizzle-orm/pg-core';

/**
 * Binary digest / opaque byte sequence (`bytea`), mapped to Node.js `Buffer`.
 */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
    dataType()
    {
        return 'bytea';
    },
});
