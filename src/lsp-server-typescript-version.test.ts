/*
 * Copyright (C) 2026 TypeFox and others.
 *
 * Licensed under the Apache License, Version 2.0 (the "License"); you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import type { TypeScriptInitializationOptions } from './ts-protocol.js';
import { TypeScriptVersionProvider } from './tsServer/versionProvider.js';
import { createServer, TestLspClient, type TestLspServer } from './test-utils.js';

const WORKSPACE_TYPESCRIPT_VERSION = '5.0.0-workspace';
const BUNDLED_TSSERVER_PATH = path.resolve('node_modules', 'typescript', 'lib', 'tsserver.js');

let root: string;
let server: TestLspServer | undefined;
let logMessage: MockInstance<TestLspClient['logMessage']>;

function installTypescript(directory: string): void {
    const packageFolder = path.join(directory, 'node_modules', 'typescript');
    fs.mkdirSync(path.join(packageFolder, 'lib'), { recursive: true });
    fs.writeFileSync(
        path.join(packageFolder, 'package.json'),
        JSON.stringify({ name: 'typescript', version: WORKSPACE_TYPESCRIPT_VERSION }),
    );
    // Only needs to stay alive until the server is shut down.
    fs.writeFileSync(path.join(packageFolder, 'lib', 'tsserver.js'), 'setInterval(() => {}, 1000);');
}

/** Initializes the server and returns the source of the TypeScript version that it has selected. */
async function getSelectedSource(
    workspace: string,
    tsserver: TypeScriptInitializationOptions['tsserver'],
): Promise<string | undefined> {
    server = await createServer({
        rootUri: pathToFileURL(workspace).toString(),
        publishDiagnostics: () => {},
        initializationOptionsOverrides: { tsserver },
    });
    const messages = logMessage.mock.calls.map(([{ message }]) => message);
    return messages.map(message => /^Using Typescript version \(([^)]+)\)/.exec(message)?.[1]).find(Boolean);
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'tsls-typescript-version-'));
    logMessage = vi.spyOn(TestLspClient.prototype, 'logMessage');
});

afterEach(() => {
    server?.shutdown();
    server = undefined;
    vi.restoreAllMocks();
    fs.rmSync(root, { force: true, recursive: true, maxRetries: 5 });
});

describe('tsserver.ignoreWorkspaceVersion', () => {
    it('uses the TypeScript of the workspace by default', async () => {
        installTypescript(root);
        expect(await getSelectedSource(root, {})).toBe('workspace');
    });

    it('ignores the TypeScript of the workspace', async () => {
        installTypescript(root);
        expect(await getSelectedSource(root, { ignoreWorkspaceVersion: true })).toBe('bundled');
    });

    it('ignores the TypeScript of a parent directory', async () => {
        installTypescript(root);
        const workspace = path.join(root, 'packages', 'foo');
        fs.mkdirSync(workspace, { recursive: true });
        expect(await getSelectedSource(workspace, { ignoreWorkspaceVersion: true })).toBe('bundled');
    });

    it('ignores the TypeScript of the workspace when tsserver.path is invalid', async () => {
        installTypescript(root);
        const tsserver = { ignoreWorkspaceVersion: true, path: path.join(root, 'missing', 'lib', 'tsserver.js') };
        expect(await getSelectedSource(root, tsserver)).toBe('bundled');
    });

    it('respects tsserver.path', async () => {
        installTypescript(root);
        const tsserver = { ignoreWorkspaceVersion: true, path: BUNDLED_TSSERVER_PATH };
        expect(await getSelectedSource(root, tsserver)).toBe('user-setting');
    });

    it('respects tsserver.fallbackPath', async () => {
        installTypescript(root);
        const tsserver = { ignoreWorkspaceVersion: true, fallbackPath: BUNDLED_TSSERVER_PATH };
        expect(await getSelectedSource(root, tsserver)).toBe('user-setting');
    });

    it('fails if there is no other TypeScript', async () => {
        installTypescript(root);
        vi.spyOn(TypeScriptVersionProvider.prototype, 'bundledVersion').mockReturnValue(null);
        await expect(getSelectedSource(root, { ignoreWorkspaceVersion: true })).rejects.toThrow(
            'The TypeScript of the workspace is ignored',
        );
    });
});
