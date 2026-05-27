/*---------------------------------------------------------------------------------------------
*  Licensed to the .NET Foundation under one or more agreements.
*  The .NET Foundation licenses this file to you under the MIT license.
*--------------------------------------------------------------------------------------------*/
import * as chai from 'chai';
import * as lodash from 'lodash';

import { DOTNET_INFORMATION_CACHE_DURATION_MS } from '../../Acquisition/CacheTimeConstants';
import { DotnetResolver } from '../../Acquisition/DotnetResolver';
import { CacheAliasCreated, CacheGetEvent, CacheInFlightHitEvent, CachePutEvent } from '../../EventStream/EventStreamEvents';
import { LocalMemoryCacheMetadata, LocalMemoryCacheSingleton } from '../../LocalMemoryCacheSingleton';
import { CommandExecutorResult } from '../../Utils/CommandExecutorResult';
import { WebRequestWorkerSingleton } from '../../Utils/WebRequestWorkerSingleton';
import { MockCommandExecutor, MockEventStream } from '../mocks/MockObjects';
import { getMockAcquisitionContext, getMockUtilityContext } from './TestUtility';
const assert = chai.assert;
const cacheTime = 90000;

suite('LocalMemoryCacheSingleton Unit Tests', function ()
{
    const eventStream = new MockEventStream();
    const mockContext = getMockAcquisitionContext('sdk', '8.0', undefined, eventStream);
    const mockUtility = getMockUtilityContext();
    const mockExecutor = new MockCommandExecutor(mockContext, mockUtility);

    this.afterEach(async () =>
    {
        LocalMemoryCacheSingleton.getInstance().invalidate();
        WebRequestWorkerSingleton.getInstance().destroy();
        eventStream.events = [];
    });

    test('It caches path lookup', async () =>
    {
        const resolver = new DotnetResolver(mockContext, mockUtility, mockExecutor);
        const result = await resolver.resolveTruePath('dotnet', null);

        const cachePutEvent = eventStream.events.find(event => event instanceof CachePutEvent && Number((event as CachePutEvent).ttl) === DOTNET_INFORMATION_CACHE_DURATION_MS
            && (event as CachePutEvent).indexStr.includes('--list-runtimes') && (event as CachePutEvent).indexStr.includes('dotnet'));

        const cacheShouldBeEmptyOneTimeEvent = eventStream.events.find(event => event instanceof CacheGetEvent
            && (event as CacheGetEvent).indexStr.includes('--list-runtimes') && (event as CacheGetEvent).value === 'undefined');

        assert.exists(cachePutEvent, `The cache put event was found: ${JSON.stringify(eventStream.events)}.`);
        assert.exists(cacheShouldBeEmptyOneTimeEvent, `The cache was checked but it was empty at first: ${JSON.stringify(eventStream.events, null, " ")}`);

        const secondResult = await resolver.resolveTruePath('dotnet', null);

        const cacheShouldHaveItEvent = eventStream.events.find(event => event instanceof CacheGetEvent
            && (event as CacheGetEvent).indexStr.includes('dotnet') && (event as CacheGetEvent).indexStr.includes('--list-runtimes') && (event as CacheGetEvent).value !== undefined);

        assert.exists(cacheShouldHaveItEvent, `The cache was checked and it wasn't empty later: ${JSON.stringify(eventStream.events, null, " ")}`);
    }).timeout(10000 * 2);

    test('It does not fail if ttl is 0', async () =>
    {
        LocalMemoryCacheSingleton.getInstance().put('foo', 'bar', { ttlMs: 0 } as LocalMemoryCacheMetadata, mockContext);
        const resultShouldNotExist = LocalMemoryCacheSingleton.getInstance().get('foo', mockContext);
        assert.equal(resultShouldNotExist, undefined, 'The cache does not cache with ttl as 0');

        LocalMemoryCacheSingleton.getInstance().put('foo', 'bar', { ttlMs: cacheTime } as LocalMemoryCacheMetadata, mockContext);
        const resultShouldExist = LocalMemoryCacheSingleton.getInstance().get('foo', mockContext);
        assert.equal(resultShouldExist, 'bar', 'The cache caches after 0 but renewed ttl.');
    });

    test('It correctly uses cache with command aliases', async () =>
    {
        const originalPath = 'dotnet';
        const aliasPath = 'C:\\Program Files\\dotnet\\dotnet.exe';

        const commandArgs = ['--list-sdks'];
        const cacheValue = {
            stdout: '10.0.100 [C:\\Program Files\\dotnet\\sdk]',
            stderr: '',
            status: '0'
        };

        const cacheCommand = {
            command: {
                commandRoot: originalPath,
                commandParts: commandArgs,
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const aliasCommand = lodash.cloneDeep(cacheCommand);
        aliasCommand.command.commandRoot = aliasPath;

        LocalMemoryCacheSingleton.getInstance().putCommand(cacheCommand, cacheValue, mockContext);

        assert.deepEqual(LocalMemoryCacheSingleton.getInstance().getCommand(cacheCommand, mockContext), cacheValue);
        assert.isUndefined(LocalMemoryCacheSingleton.getInstance().getCommand(aliasCommand, mockContext));

        LocalMemoryCacheSingleton.getInstance().aliasCommandAsAnotherCommandRoot(aliasPath, originalPath, eventStream);
        assert.deepEqual(LocalMemoryCacheSingleton.getInstance().getCommand(aliasCommand, mockContext), cacheValue);

        const aliasEvent = eventStream.events.find(event =>
            event instanceof CacheAliasCreated &&
            (event as CacheAliasCreated).eventMessage.includes(aliasPath)
        );
        assert.exists(aliasEvent);
    });

    test('It handles command options with different properties correctly', async () =>
    {
        const commandRoot = 'dotnet';
        const commandArgs = ['--list-runtimes'];
        const outputValue = {
            stdout: 'Microsoft.NETCore.App 10.0.1',
            stderr: '',
            status: '0'
        };

        const originalCommand = {
            command: {
                commandRoot: commandRoot,
                commandParts: commandArgs,
                runUnderSudo: false
            },
            options: { ttl: cacheTime, env: { 'LANG': 'en-US' }, dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const reorderedCommand = {
            command: {
                commandRoot: commandRoot,
                commandParts: commandArgs,
                runUnderSudo: false
            },
            options: { env: { 'LANG': 'en-US' }, ttl: cacheTime, dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const differentCommand = {
            command: {
                commandRoot: commandRoot,
                commandParts: commandArgs,
                runUnderSudo: false
            },
            options: { ttl: cacheTime, verbose: true, dotnetInstallToolCacheTtlMs: cacheTime }
        };

        LocalMemoryCacheSingleton.getInstance().putCommand(originalCommand, outputValue, mockContext);

        assert.deepEqual(LocalMemoryCacheSingleton.getInstance().getCommand(originalCommand, mockContext), outputValue, 'The original command should return the cached value.');
        assert.deepEqual(LocalMemoryCacheSingleton.getInstance().getCommand(reorderedCommand, mockContext), outputValue, 'The reordered command should return the same cached value.');
        assert.equal(LocalMemoryCacheSingleton.getInstance().getCommand(differentCommand, mockContext), undefined, 'A command with different options values should not be cached');
    });

    test('It invalidates only entries containing a specific substring', async () =>
    {
        const installPath = '/home/user/.dotnet/10.0.5~x64~aspnetcore';
        const globalPath = '/usr/share/dotnet';

        // Cache entries for the local install path
        LocalMemoryCacheSingleton.getInstance().put(
            `"${installPath}/dotnet" --list-runtimes --arch x64{"env":"..."}`,
            { stdout: '', stderr: 'not found', status: '127' },
            { ttlMs: cacheTime },
            mockContext
        );

        // Cache entries for the global dotnet
        LocalMemoryCacheSingleton.getInstance().put(
            `"${globalPath}/dotnet" --list-runtimes --arch x64{"env":"..."}`,
            { stdout: 'Microsoft.NETCore.App 10.0.4', stderr: '', status: '0' },
            { ttlMs: cacheTime },
            mockContext
        );

        // Invalidate only the local install path entries
        LocalMemoryCacheSingleton.getInstance().invalidateEntriesContaining(installPath, mockContext);

        // Local path entry should be gone
        const localResult = LocalMemoryCacheSingleton.getInstance().get(
            `"${installPath}/dotnet" --list-runtimes --arch x64{"env":"..."}`,
            mockContext
        );
        assert.isUndefined(localResult, 'The local install path cache entry should be invalidated');

        // Global path entry should still exist
        const globalResult = LocalMemoryCacheSingleton.getInstance().get(
            `"${globalPath}/dotnet" --list-runtimes --arch x64{"env":"..."}`,
            mockContext
        );
        assert.isDefined(globalResult, 'The global dotnet cache entry should not be invalidated');
    });

    test('It invalidates all dotnet entries for global install/uninstall', async () =>
    {
        // Cache entries for multiple dotnet paths
        LocalMemoryCacheSingleton.getInstance().put(
            `"dotnet" --list-runtimes --arch x64{"env":"..."}`,
            { stdout: 'Microsoft.NETCore.App 10.0.4', stderr: '', status: '0' },
            { ttlMs: cacheTime },
            mockContext
        );

        LocalMemoryCacheSingleton.getInstance().put(
            `"/usr/share/dotnet/dotnet" --list-sdks --arch x64{"env":"..."}`,
            { stdout: '10.0.200 [/usr/share/dotnet/sdk]', stderr: '', status: '0' },
            { ttlMs: cacheTime },
            mockContext
        );

        // Also cache a non-dotnet entry
        LocalMemoryCacheSingleton.getInstance().put(
            `which which{"env":"..."}`,
            { stdout: '/usr/bin/which', stderr: '', status: '0' },
            { ttlMs: cacheTime },
            mockContext
        );

        // Invalidate with 'dotnet' substring (simulating global install/uninstall)
        LocalMemoryCacheSingleton.getInstance().invalidateEntriesContaining('dotnet', mockContext);

        // Both dotnet entries should be gone
        assert.isUndefined(
            LocalMemoryCacheSingleton.getInstance().get(`"dotnet" --list-runtimes --arch x64{"env":"..."}`, mockContext),
            'The bare dotnet cache entry should be invalidated'
        );
        assert.isUndefined(
            LocalMemoryCacheSingleton.getInstance().get(`"/usr/share/dotnet/dotnet" --list-sdks --arch x64{"env":"..."}`, mockContext),
            'The full-path dotnet cache entry should be invalidated'
        );

        // Non-dotnet entry should survive
        assert.isDefined(
            LocalMemoryCacheSingleton.getInstance().get(`which which{"env":"..."}`, mockContext),
            'The non-dotnet cache entry should not be invalidated'
        );
    });

    test('It does nothing when no entries match the substring', async () =>
    {
        LocalMemoryCacheSingleton.getInstance().put('some-key', 'some-value', { ttlMs: cacheTime }, mockContext);

        // Invalidate with a substring that matches nothing
        LocalMemoryCacheSingleton.getInstance().invalidateEntriesContaining('/nonexistent/path', mockContext);

        assert.equal(
            LocalMemoryCacheSingleton.getInstance().get('some-key', mockContext),
            'some-value',
            'Unrelated cache entries should not be affected'
        );
    });

    test('In-flight dedup returns the same promise for identical concurrent commands', async () =>
    {
        const commandKey = {
            command: {
                commandRoot: 'dotnet',
                commandParts: ['--list-runtimes', '--arch', 'x64'],
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        let resolvePromise: (value: CommandExecutorResult) => void;
        const sharedPromise = new Promise<CommandExecutorResult>((resolve) =>
        {
            resolvePromise = resolve;
        });

        // Register an in-flight command
        LocalMemoryCacheSingleton.getInstance().setInFlightCommand(commandKey, sharedPromise, mockContext);

        // A second lookup should return the same promise
        const inFlightResult = LocalMemoryCacheSingleton.getInstance().getInFlightCommand(commandKey, mockContext);
        assert.isDefined(inFlightResult, 'The in-flight promise should be found');
        assert.strictEqual(inFlightResult, sharedPromise, 'The same promise should be returned');

        // Verify the in-flight hit event was emitted
        const inFlightHitEvent = eventStream.events.find(event => event instanceof CacheInFlightHitEvent);
        assert.exists(inFlightHitEvent, 'An in-flight hit event should be emitted');

        // Resolve and verify cleanup
        resolvePromise!({ stdout: 'Microsoft.NETCore.App 9.0.0', stderr: '', status: '0' });
        await sharedPromise;
        LocalMemoryCacheSingleton.getInstance().removeInFlightCommand(commandKey);

        const afterRemoval = LocalMemoryCacheSingleton.getInstance().getInFlightCommand(commandKey, mockContext);
        assert.isUndefined(afterRemoval, 'After removal, no in-flight promise should exist');
    });

    test('In-flight dedup returns undefined when no command is in flight', async () =>
    {
        const commandKey = {
            command: {
                commandRoot: 'dotnet',
                commandParts: ['--list-sdks', '--arch', 'x64'],
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const result = LocalMemoryCacheSingleton.getInstance().getInFlightCommand(commandKey, mockContext);
        assert.isUndefined(result, 'No in-flight promise should exist when none was registered');
    });

    test('Invalidate clears in-flight commands', async () =>
    {
        const commandKey = {
            command: {
                commandRoot: 'dotnet',
                commandParts: ['--list-runtimes'],
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const promise = Promise.resolve({ stdout: '', stderr: '', status: '0' } as CommandExecutorResult);
        LocalMemoryCacheSingleton.getInstance().setInFlightCommand(commandKey, promise, mockContext);

        LocalMemoryCacheSingleton.getInstance().invalidate(mockContext);

        const result = LocalMemoryCacheSingleton.getInstance().getInFlightCommand(commandKey, mockContext);
        assert.isUndefined(result, 'In-flight promises should be cleared after invalidate');
    });

    test('In-flight dedup works with command aliases', async () =>
    {
        const originalPath = 'dotnet';
        const aliasPath = 'C:\\Program Files\\dotnet\\dotnet.exe';

        const commandKey = {
            command: {
                commandRoot: originalPath,
                commandParts: ['--list-runtimes'],
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const promise = Promise.resolve({ stdout: 'Microsoft.NETCore.App 9.0.0', stderr: '', status: '0' } as CommandExecutorResult);
        LocalMemoryCacheSingleton.getInstance().setInFlightCommand(commandKey, promise, mockContext);

        // Alias the command root
        LocalMemoryCacheSingleton.getInstance().aliasCommandAsAnotherCommandRoot(aliasPath, originalPath, eventStream);

        // Look up using the alias path - should find the in-flight promise
        const aliasKey = {
            command: {
                commandRoot: aliasPath,
                commandParts: ['--list-runtimes'],
                runUnderSudo: false
            },
            options: { dotnetInstallToolCacheTtlMs: cacheTime }
        };

        const result = LocalMemoryCacheSingleton.getInstance().getInFlightCommand(aliasKey, mockContext);
        assert.isDefined(result, 'The in-flight promise should be found via alias');
        assert.strictEqual(result, promise, 'The same promise should be returned via alias');
    });
});
