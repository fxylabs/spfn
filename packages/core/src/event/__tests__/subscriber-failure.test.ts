/**
 * An event subscriber's failure is contained whichever way it fails (#537)
 *
 * `trigger` called every subscriber inside the array it handed to
 * `Promise.allSettled`. A subscriber that is an ordinary function and throws
 * threw out of that `.map` before any result existed: the subscribers after it
 * were never called, no `Event handler error` line was written, and `emit` (or,
 * on the cache path, the delivery callback) rejected. The job-queue fan-out had
 * the same shape. An `async` subscriber that rejected was contained.
 *
 * S6 pins that every subscriber starts inside `emit`, before it returns, in
 * registration order, none waiting for another. Job-queue senders are not
 * pinned the same way: `emit` starts them only after the subscribers settle.
 *
 * A `localOnly` subscriber runs through the same `createHandlerManager().trigger`
 * as a plain one, so S1 covers it.
 *
 * | #   | act                                                     | goes unnoticed without the row                                      |
 * | --- | ------------------------------------------------------- | ------------------------------------------------------------------- |
 * | S1  | in process: 1st subscriber throws, 2nd records          | a sync throw skipping later subscribers, unlogged, rejecting `emit` |
 * | S2  | cache path (fake Redis): same two subscribers           | the delivery callback rejecting, the 2nd subscriber never called    |
 * | S3  | two job-queue senders, the 1st throws                   | the 2nd sender skipped, no job-queue error line, `emit` rejecting   |
 * | S4  | twin: 1st subscriber `async` and rejects                | the contained failure logged twice, or a later subscriber skipped   |
 * | S5  | twin: subscriber returns nothing, synchronously         | a subscriber that succeeds without a promise read as a failure      |
 * | S6  | twin: plain, slow `async`, plain subscriber; no thrower | a call put off past `emit`'s return, or one awaiting the one before |
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { Type } from '@sinclair/typebox';

import { defineEvent } from '../event';
import { createRedisPubSubCache } from '../cache-transport';
import type { JobQueueSender, PubSubCache } from '../types';
import { FakeBus, FakeRedis } from './fake-redis';

vi.mock('@spfn/core/logger', () =>
{
    const sink: any = { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() };
    sink.child = () => sink;

    return { logger: sink };
});
import { logger } from '@spfn/core/logger';

const schema = Type.Object({ n: Type.Number() });
const thrown = new Error('subscriber failed');

afterEach(() =>
{
    vi.clearAllMocks();
});

function errorLines(message: string): unknown[][]
{
    return vi.mocked(logger.error).mock.calls.filter(call => call[0] === message);
}

function throwing(): never
{
    throw thrown;
}

/**
 * A cache whose delivery callback — the one `useCache` hands to `subscribe` —
 * records how each delivery settled.
 */
function recordingDeliveries(cache: PubSubCache): { cache: PubSubCache; settled: Promise<string>[] }
{
    const settled: Promise<string>[] = [];

    return {
        settled,
        cache: {
            ...cache,
            subscribe: (name, handler) => cache.subscribe(name, (message) =>
            {
                const delivery = Promise.resolve(handler(message));
                settled.push(delivery.then(() => 'resolved', () => 'rejected'));

                return delivery;
            }),
        },
    };
}

describe('a subscriber that throws synchronously is contained', () =>
{
    it('S1 in process: the next subscriber runs, one handler error line, emit resolves', async () =>
    {
        const event = defineEvent('test.s1', schema);
        const second = vi.fn();
        event.subscribe(throwing);
        event.subscribe(second);

        await expect(event.emit({ n: 1 })).resolves.toBeUndefined();

        expect(second).toHaveBeenCalledWith({ n: 1 });
        expect(errorLines('Event handler error: test.s1')).toEqual([['Event handler error: test.s1', { error: thrown }]]);
    });

    it('S2 cache path: a delivery reaches both subscribers and its callback does not reject', async () =>
    {
        const event = defineEvent('test.s2', schema);
        const { cache, settled } = recordingDeliveries(createRedisPubSubCache(new FakeRedis(new FakeBus()), 'spfn:sse:'));
        await event.useCache(cache);
        const second = vi.fn();
        event.subscribe(throwing);
        event.subscribe(second);

        await event.emit({ n: 2 });

        expect(await Promise.all(settled)).toEqual(['resolved']);
        expect(second).toHaveBeenCalledWith({ n: 2 });
        expect(errorLines('Event handler error: test.s2')).toEqual([['Event handler error: test.s2', { error: thrown }]]);
    });

    it('S3 job queues: the next sender gets the payload, one job-queue error line, emit resolves', async () =>
    {
        const event = defineEvent('test.s3', schema);
        const second = vi.fn<JobQueueSender>(async () => undefined);
        event._registerJobQueue('queue-1', throwing);
        event._registerJobQueue('queue-2', second);

        await expect(event.emit({ n: 3 })).resolves.toBeUndefined();

        expect(second).toHaveBeenCalledWith('queue-2', { n: 3 });
        expect(errorLines('Failed to send event to job queue: queue-1')).toEqual([
            ['Failed to send event to job queue: queue-1', { error: thrown }],
        ]);
        expect(errorLines('Failed to send event to job queue: queue-2')).toEqual([]);
    });
});

describe('twins that do not move', () =>
{
    it('S4 an async subscriber that rejects: the next one runs, one handler error line, emit resolves', async () =>
    {
        const event = defineEvent('test.s4', schema);
        const second = vi.fn();
        event.subscribe(async () => throwing());
        event.subscribe(second);

        await expect(event.emit({ n: 4 })).resolves.toBeUndefined();

        expect(second).toHaveBeenCalledWith({ n: 4 });
        expect(errorLines('Event handler error: test.s4')).toEqual([['Event handler error: test.s4', { error: thrown }]]);
    });

    it('S5 a subscriber that succeeds synchronously and returns nothing writes no error line', async () =>
    {
        const event = defineEvent('test.s5', schema);
        const only = vi.fn((): void => undefined);
        event.subscribe(only);

        await expect(event.emit({ n: 5 })).resolves.toBeUndefined();

        expect(only).toHaveBeenCalledWith({ n: 5 });
        expect(logger.error).not.toHaveBeenCalled();
    });

    it('S6 subscribers start inside emit, in registration order, none waiting for another', async () =>
    {
        const event = defineEvent('test.s6', schema);
        const order: string[] = [];
        event.subscribe(() =>
        {
            order.push('A');
        });
        event.subscribe(async () =>
        {
            order.push('C');
            await new Promise(resolve => setTimeout(resolve, 5));
            order.push('C-end');
        });
        event.subscribe(() =>
        {
            order.push('D');
        });

        const pending = event.emit({ n: 6 });
        const atReturn = [...order];
        await pending;

        expect(atReturn).toEqual(['A', 'C', 'D']);
        expect(order).toEqual(['A', 'C', 'D', 'C-end']);
        expect(logger.error).not.toHaveBeenCalled();
    });
});
